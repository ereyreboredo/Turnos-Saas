import {
    MAX_OUTBOUND_ATTEMPTS,
    findActiveAppointmentForPatients,
    getRetryableInboundMessages,
    logOutboundMessage,
    updateInboundDeliveryState,
    type IntentType,
} from "./persistence.js";
import { WhatsAppApiError, sendWhatsAppText } from "./whatsapp.js";

const RETRY_BACKOFF_MS = [60_000, 180_000, 600_000, 1_800_000];

let retryInProgress = false;

export function buildReplyText(intent: IntentType): string {
    switch (intent) {
        case "CONFIRM":
            return "¡Listo! Tu asistencia al turno quedó confirmada. Cualquier cosa nos avisás.";
        case "CANCEL":
            return "Entendido, cancelamos tu turno. Si querés que te busquemos otro horario, respondé este mensaje.";
        case "RESCHEDULE":
            return "Anotamos tu pedido de reprogramación. En breve te escribimos con opciones de horario.";
        default:
            return "Recibimos tu mensaje. Un encargado va a revisarlo y te responde a la brevedad.";
    }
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
    previousAttempts?: number;
}): Promise<{ sent: boolean; messageId: string | null; error?: string }> {
    const replyText = buildReplyText(params.intent);
    const attemptNumber = (params.previousAttempts ?? 0) + 1;
    const nowIso = new Date().toISOString();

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
            next_retry_at: null,
            outbound_wamid: sent.messageId ?? null,
            updated_at: nowIso,
        });

        return { sent: true, messageId: sent.messageId ?? null };
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const apiError = err instanceof WhatsAppApiError ? err : null;
        const exhausted = attemptNumber >= MAX_OUTBOUND_ATTEMPTS;
        const delayMs = RETRY_BACKOFF_MS[Math.min(attemptNumber - 1, RETRY_BACKOFF_MS.length - 1)];
        const nextRetryAt = exhausted ? null : new Date(Date.now() + delayMs).toISOString();

        await updateInboundDeliveryState(params.messageLogId, params.rawPayload, {
            status: exhausted ? "exhausted" : "failed",
            attempts: attemptNumber,
            last_error: errorMessage,
            error_status: apiError?.status ?? null,
            error_code: apiError?.code ?? null,
            retryable: apiError?.retryable ?? true,
            next_retry_at: nextRetryAt,
            updated_at: nowIso,
        });

        return { sent: false, messageId: null, error: errorMessage };
    }
}

export async function retryPendingOutboundReplies(options?: {
    limit?: number;
    includeUntrackedLegacy?: boolean;
}): Promise<{ checked: number; sent: number; failed: number }> {
    if (retryInProgress) {
        return { checked: 0, sent: 0, failed: 0 };
    }

    retryInProgress = true;
    try {
        const pending = await getRetryableInboundMessages(options);
        let sentCount = 0;
        let failedCount = 0;

        for (const msg of pending) {
            let appointmentId = msg.appointment_id;
            if (!appointmentId) {
                const activeAppt = await findActiveAppointmentForPatients(msg.clinic_id, [msg.patient_id]);
                appointmentId = activeAppt?.id ?? null;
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
                previousAttempts: msg.delivery?.attempts ?? 0,
            });

            if (result.sent) {
                sentCount++;
            } else {
                failedCount++;
                console.error(`[retry-outbound] Falló reenvío para inbound ${msg.id}: ${result.error}`);
            }
        }

        return { checked: pending.length, sent: sentCount, failed: failedCount };
    } finally {
        retryInProgress = false;
    }
}
