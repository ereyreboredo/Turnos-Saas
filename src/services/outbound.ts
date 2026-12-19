import {
    MAX_OUTBOUND_ATTEMPTS,
    WHATSAPP_SERVICE_WINDOW_MS,
    extractDeliveryMetadata,
    findActiveAppointmentsForPatients,
    getRetryableInboundMessages,
    logOutboundMessage,
    updateInboundDeliveryState,
    type InboundReplyContext,
    type IntentType,
} from "./persistence.js";
import {
    WhatsAppApiError,
    formatWhatsAppErrorLog,
    sendWhatsAppText,
    type WhatsAppErrorCategory,
} from "./whatsapp.js";

const RETRY_BACKOFF_MS = [60_000, 180_000, 600_000, 1_800_000];
const DEFAULT_TIMEZONE = "America/Argentina/Buenos_Aires";

let retryInProgress = false;
const inFlightInboundDeliveryIds = new Set<string>();

export function formatAppointmentDateTime(
    scheduledAtIso: string,
    timezone?: string | null
): string {
    const date = new Date(scheduledAtIso);
    if (Number.isNaN(date.getTime())) {
        return scheduledAtIso;
    }

    return date.toLocaleString("es-AR", {
        weekday: "short",
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: timezone || DEFAULT_TIMEZONE,
    });
}

function formatStatusLabel(status?: string | null): string {
    switch (status) {
        case "pending_confirmation":
            return "pendiente";
        case "confirmed":
            return "confirmado";
        case "reschedule_requested":
            return "reprogramación solicitada";
        case "cancelled":
            return "cancelado";
        case "completed":
            return "finalizado";
        case "no_show":
            return "ausente";
        default:
            return status ?? "activo";
    }
}

export function buildReplyText(
    intent: IntentType,
    context?: InboundReplyContext | null
): string {
    const clinicSuffix = context?.clinicName ? ` en ${context.clinicName}` : "";

    // Caso 1: múltiples turnos activos -> no modificar ninguno y explicar claramente cómo responder
    if (context?.resolution === "multiple" && context.candidateAppointments?.length) {
        const list = context.candidateAppointments
            .map(
                (appt, idx) =>
                    `${idx + 1}) ${formatAppointmentDateTime(appt.scheduled_at, context.clinicTimezone)} (${formatStatusLabel(appt.status)})`
            )
            .join("\n");

        let instruction: string;
        switch (intent) {
            case "CONFIRM":
                instruction =
                    'Todavía no confirmamos ninguno para evitar un error. No respondas solo "sí" ni "confirmo": ' +
                    'escribí el número de opción (o fecha/hora) junto con la acción (ej.: "confirmo el 1") y recepción lo actualiza manualmente, ' +
                    "o aguardá a que te escribamos.";
                break;
            case "CANCEL":
                instruction =
                    'Todavía no cancelamos ninguno para evitar un error. No respondas solo "cancelo": ' +
                    'escribí el número de opción (o fecha/hora) junto con la acción (ej.: "cancelo el 1") y recepción lo actualiza manualmente, ' +
                    "o aguardá a que te escribamos.";
                break;
            case "RESCHEDULE":
                instruction =
                    "Todavía no modificamos ninguno para evitar un error. " +
                    'Escribí el número de opción (o fecha/hora) junto con los días y franja que preferís (ej.: "reprogramo el 1 para el viernes a la tarde") ' +
                    "y recepción te responde manualmente, o aguardá a que te escribamos.";
                break;
            default:
                instruction =
                    'Para ayudarte mejor, escribí el número de opción (o fecha/hora) del turno al que te referís (ej.: "turno 1") ' +
                    "y recepción te responde a la brevedad, o aguardá a que te escribamos.";
                break;
        }

        return `Encontramos varios turnos próximos${clinicSuffix}:\n${list}\n${instruction}`;
    }

    // Caso 2: sin turno activo -> no confirmar/cancelar en falso
    if (context?.resolution === "none") {
        if (intent === "CANCEL") {
            return `No encontramos ningún turno activo asociado a tu número${clinicSuffix} para cancelar. Si reservaste con otro teléfono, avisanos y un encargado te ayuda a revisarlo.`;
        }
        if (intent === "RESCHEDULE") {
            return `No encontramos un turno activo asociado a tu número${clinicSuffix} para reprogramar. Contanos qué día y franja horaria buscás y un encargado te responde a la brevedad.`;
        }
        if (intent === "CONFIRM") {
            return `No encontramos un turno pendiente asociado a tu número${clinicSuffix} para confirmar. Si te llegó el recordatorio a otro teléfono o ya cancelaste, un encargado va a revisarlo.`;
        }
        return `Recibimos tu mensaje${clinicSuffix}. Un encargado va a revisarlo y te responde a la brevedad.`;
    }

    const slotLabel = context?.appointmentScheduledAt
        ? ` del ${formatAppointmentDateTime(context.appointmentScheduledAt, context.clinicTimezone)}`
        : "";

    // Caso 3: transición inválida o estado terminal (ej. turno ya cancelado)
    if (context?.transitionReason === "invalid_transition") {
        const statusLabel = formatStatusLabel(context.appointmentStatus);
        return `Tu turno${slotLabel}${clinicSuffix} figura actualmente como ${statusLabel}, por lo que no pudimos actualizarlo automáticamente. Un encargado va a revisar tu caso y te escribe a la brevedad.`;
    }

    // Caso 4: flujo de turno único
    switch (intent) {
        case "CONFIRM":
            if (context?.transitionReason === "already_in_status") {
                return `Tu turno${slotLabel}${clinicSuffix} ya estaba confirmado. ¡Te esperamos!`;
            }
            return `¡Listo! Confirmamos tu asistencia al turno${slotLabel}${clinicSuffix}. Cualquier cambio nos avisás por acá.`;
        case "CANCEL":
            return (
                `Listo, registramos la cancelación de tu turno${slotLabel}${clinicSuffix}. ` +
                "Si más adelante querés agendar un nuevo horario, respondé este mensaje con el día y turno que preferís."
            );
        case "RESCHEDULE":
            return (
                `Registramos tu pedido de reprogramación para el turno${slotLabel}${clinicSuffix}. ` +
                "Para agilizarlo, respondé indicando qué días y franja horaria te sirven y te pasamos opciones disponibles."
            );
        default:
            return `Recibimos tu mensaje${clinicSuffix}. Un encargado va a revisarlo y te responde a la brevedad.`;
    }
}

export interface DeliverInboundReplyResult {
    sent: boolean;
    messageId: string | null;
    retryable?: boolean;
    errorCategory?: WhatsAppErrorCategory | "window_expired";
    skipped?: boolean;
    error?: string;
}

export interface RetrySummary {
    checked: number;
    sent: number;
    failed: number;
    nonRetryable: number;
    skipped?: boolean;
}

export async function deliverInboundReply(params: {
    messageLogId: string;
    clinicId: string;
    phoneNumberId: string;
    patientId: string;
    appointmentId: string | null;
    toPhone: string;
    intent: IntentType;
    summary?: string | null;
    rawPayload: unknown;
    replyContext?: InboundReplyContext | null;
    inboundCreatedAt?: string | null;
    previousAttempts?: number;
}): Promise<DeliverInboundReplyResult> {
    if (inFlightInboundDeliveryIds.has(params.messageLogId)) {
        return {
            sent: false,
            messageId: null,
            retryable: true,
            skipped: true,
            error: "Envío ya en curso para este mensaje inbound",
        };
    }

    const replyContext =
        params.replyContext ?? extractDeliveryMetadata(params.rawPayload)?.reply_context ?? null;
    const attemptNumber = (params.previousAttempts ?? 0) + 1;
    const nowIso = new Date().toISOString();

    // Regla de Meta: fuera de la ventana de 24 h solo se permiten mensajes con plantilla aprobada
    if (params.inboundCreatedAt) {
        const createdMs = Date.parse(params.inboundCreatedAt);
        if (!Number.isNaN(createdMs) && Date.now() - createdMs > WHATSAPP_SERVICE_WINDOW_MS) {
            const errorMessage =
                "Ventana de servicio de 24 h vencida; se requiere plantilla aprobada de Meta para responder.";
            console.error(
                `[ALERTA][WhatsApp][24H_WINDOW] ${errorMessage} | inbound=${params.messageLogId} | phone=${params.toPhone}`
            );

            await updateInboundDeliveryState(params.messageLogId, params.rawPayload, {
                status: "non_retryable",
                attempts: attemptNumber,
                last_error: errorMessage,
                error_status: null,
                error_code: null,
                error_category: "window_expired",
                retryable: false,
                next_retry_at: null,
                reply_context: replyContext,
                updated_at: nowIso,
            });

            return {
                sent: false,
                messageId: null,
                retryable: false,
                errorCategory: "window_expired",
                error: errorMessage,
            };
        }
    }

    inFlightInboundDeliveryIds.add(params.messageLogId);
    const replyText = buildReplyText(params.intent, replyContext);

    try {
        const sent = await sendWhatsAppText({
            phoneNumberId: params.phoneNumberId,
            toPhone: params.toPhone,
            text: replyText,
        });

        await logOutboundMessage({
            clinicId: params.clinicId,
            patientId: params.patientId,
            appointmentId: params.appointmentId,
            phoneE164: params.toPhone,
            body: replyText,
            intent: params.intent,
            summary: params.summary ?? null,
            whatsappMessageId: sent.messageId ?? null,
            rawPayload: sent.raw,
        });

        await updateInboundDeliveryState(params.messageLogId, params.rawPayload, {
            status: "sent",
            attempts: attemptNumber,
            last_error: null,
            error_status: null,
            error_code: null,
            error_category: null,
            retryable: true,
            next_retry_at: null,
            outbound_wamid: sent.messageId ?? null,
            reply_context: replyContext,
            updated_at: nowIso,
        });

        return { sent: true, messageId: sent.messageId ?? null };
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const apiError = err instanceof WhatsAppApiError ? err : null;
        const retryable = apiError ? apiError.retryable : true;
        const errorCategory: WhatsAppErrorCategory = apiError?.category ?? "transient";
        const exhausted = retryable && attemptNumber >= MAX_OUTBOUND_ATTEMPTS;
        const delayMs = RETRY_BACKOFF_MS[Math.min(attemptNumber - 1, RETRY_BACKOFF_MS.length - 1)];
        const nextRetryAt =
            !retryable || exhausted ? null : new Date(Date.now() + delayMs).toISOString();
        const status = !retryable ? "non_retryable" : exhausted ? "exhausted" : "failed";

        if (apiError && !retryable) {
            console.error(
                formatWhatsAppErrorLog(
                    apiError,
                    `inbound=${params.messageLogId} | phone=${params.toPhone}`
                )
            );
        }

        await updateInboundDeliveryState(params.messageLogId, params.rawPayload, {
            status,
            attempts: attemptNumber,
            last_error: errorMessage,
            error_status: apiError?.status ?? null,
            error_code: apiError?.code ?? null,
            error_category: errorCategory,
            retryable,
            next_retry_at: nextRetryAt,
            reply_context: replyContext,
            updated_at: nowIso,
        });

        return {
            sent: false,
            messageId: null,
            retryable,
            errorCategory,
            error: errorMessage,
        };
    } finally {
        inFlightInboundDeliveryIds.delete(params.messageLogId);
    }
}

export async function retryPendingOutboundReplies(options?: {
    limit?: number;
    includeUntrackedLegacy?: boolean;
}): Promise<RetrySummary> {
    if (retryInProgress) {
        console.warn("[retry-outbound] Ciclo anterior todavía en ejecución; se omite solapamiento.");
        return { checked: 0, sent: 0, failed: 0, nonRetryable: 0, skipped: true };
    }

    retryInProgress = true;
    try {
        const pending = await getRetryableInboundMessages(options);
        let sentCount = 0;
        let failedCount = 0;
        let nonRetryableCount = 0;

        for (const msg of pending) {
            if (inFlightInboundDeliveryIds.has(msg.id)) {
                continue;
            }

            const existingContext = msg.delivery?.reply_context ?? null;
            let appointmentId = msg.appointment_id;
            if (!appointmentId && !existingContext) {
                const activeAppts = await findActiveAppointmentsForPatients(
                    msg.clinic_id,
                    [msg.patient_id],
                    2
                );
                if (activeAppts.length === 1) {
                    appointmentId = activeAppts[0].id;
                }
            }

            const result = await deliverInboundReply({
                messageLogId: msg.id,
                clinicId: msg.clinic_id,
                phoneNumberId: msg.phone_number_id,
                patientId: msg.patient_id,
                appointmentId,
                toPhone: msg.phone_e164,
                intent: msg.intent,
                summary: msg.summary,
                rawPayload: msg.raw_payload,
                replyContext: existingContext,
                inboundCreatedAt: msg.created_at,
                previousAttempts: msg.delivery?.attempts ?? 0,
            });

            if (result.skipped) {
                continue;
            }

            if (result.sent) {
                sentCount++;
            } else if (result.retryable === false) {
                nonRetryableCount++;
            } else {
                failedCount++;
                console.error(`[retry-outbound] Falló reenvío temporal para inbound ${msg.id}: ${result.error}`);
            }
        }

        return {
            checked: pending.length,
            sent: sentCount,
            failed: failedCount,
            nonRetryable: nonRetryableCount,
        };
    } finally {
        retryInProgress = false;
    }
}
