import { createClient } from "@supabase/supabase-js";

export const supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export type IntentType = "CONFIRM" | "CANCEL" | "RESCHEDULE" | "OTHER";

export type DeliveryStatus = "pending" | "sent" | "failed" | "exhausted" | "non_retryable";

export type AppointmentResolution = "none" | "single" | "multiple";

export type TransitionReason = "ok" | "already_in_status" | "invalid_transition" | "no_op";

export interface AppointmentSummary {
    id: string;
    patient_id: string;
    status: string;
    scheduled_at: string;
}

export interface TransitionCheckResult {
    allowed: boolean;
    targetStatus: string | null;
    reason: TransitionReason;
}

export interface InboundReplyContext {
    clinicName?: string | null;
    clinicTimezone?: string | null;
    resolution: AppointmentResolution;
    appointmentStatus?: string | null;
    appointmentScheduledAt?: string | null;
    candidateAppointments?: Array<{
        id: string;
        status: string;
        scheduled_at: string;
    }>;
    transitionReason?: TransitionReason | null;
}

export interface InboundDeliveryState {
    status: DeliveryStatus;
    attempts: number;
    last_error?: string | null;
    error_status?: number | null;
    error_code?: number | null;
    error_category?: string | null;
    retryable?: boolean;
    next_retry_at?: string | null;
    outbound_wamid?: string | null;
    reply_context?: InboundReplyContext | null;
    updated_at: string;
}

export interface AppointmentTransition {
    appointment_id: string;
    previous_status: string;
    new_status: string;
    changed: boolean;
}

export interface RetryableInboundMessage {
    id: string;
    clinic_id: string;
    phone_number_id: string;
    patient_id: string;
    appointment_id: string | null;
    phone_e164: string;
    intent: IntentType;
    summary: string | null;
    raw_payload: unknown;
    created_at: string;
    delivery: InboundDeliveryState | null;
}

export const MAX_OUTBOUND_ATTEMPTS = 5;
export const ACTIVE_APPOINTMENT_STATUSES = [
    "pending_confirmation",
    "confirmed",
    "reschedule_requested",
];
export const WHATSAPP_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const PENDING_GRACE_MS = 30 * 1000;

const ALLOWED_TRANSITIONS: Record<string, Partial<Record<IntentType, string>>> = {
    pending_confirmation: {
        CONFIRM: "confirmed",
        CANCEL: "cancelled",
        RESCHEDULE: "reschedule_requested",
    },
    confirmed: {
        CONFIRM: "confirmed",
        CANCEL: "cancelled",
        RESCHEDULE: "reschedule_requested",
    },
    reschedule_requested: {
        CONFIRM: "confirmed",
        CANCEL: "cancelled",
        RESCHEDULE: "reschedule_requested",
    },
    // Estados terminales: no se reabren automáticamente sin regla explícita
    cancelled: {},
    completed: {},
    no_show: {},
};

export function validateAppointmentTransition(
    currentStatus: string,
    intent: IntentType
): TransitionCheckResult {
    if (intent === "OTHER") {
        return { allowed: false, targetStatus: null, reason: "no_op" };
    }

    const targetStatus = ALLOWED_TRANSITIONS[currentStatus]?.[intent] ?? null;
    if (!targetStatus) {
        return { allowed: false, targetStatus: null, reason: "invalid_transition" };
    }
    if (targetStatus === currentStatus) {
        return { allowed: false, targetStatus, reason: "already_in_status" };
    }
    return { allowed: true, targetStatus, reason: "ok" };
}

export function buildPhoneCandidates(rawPhone: string): string[] {
    const trimmed = rawPhone.trim();
    const digits = trimmed.replace(/\D/g, "");
    const candidates = new Set<string>([trimmed]);

    if (digits) {
        candidates.add(digits);
        candidates.add(`+${digits}`);

        if (/^549\d{10}$/.test(digits)) {
            const withoutNine = `54${digits.slice(3)}`;
            candidates.add(withoutNine);
            candidates.add(`+${withoutNine}`);
        } else if (/^54\d{10}$/.test(digits)) {
            const withNine = `549${digits.slice(2)}`;
            candidates.add(withNine);
            candidates.add(`+${withNine}`);
        }
    }

    return Array.from(candidates).filter(Boolean);
}

export function withDeliveryMetadata(
    rawPayload: unknown,
    delivery: InboundDeliveryState
): Record<string, unknown> {
    const base =
        rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
            ? (rawPayload as Record<string, unknown>)
            : { value: rawPayload };

    return {
        ...base,
        _delivery: delivery,
    };
}

export function extractDeliveryMetadata(rawPayload: unknown): InboundDeliveryState | null {
    if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
        return null;
    }
    const candidate = (rawPayload as Record<string, unknown>)._delivery;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        return null;
    }
    return candidate as InboundDeliveryState;
}

export async function findActiveAppointmentsForPatients(
    clinicId: string,
    patientIds: string[],
    limit = 5
): Promise<AppointmentSummary[]> {
    if (patientIds.length === 0) return [];

    const { data, error } = await supabase
        .from("appointments")
        .select("id, patient_id, status, scheduled_at")
        .eq("clinic_id", clinicId)
        .in("patient_id", patientIds)
        .in("status", ACTIVE_APPOINTMENT_STATUSES)
        .order("scheduled_at", { ascending: true })
        .limit(limit);

    if (error) throw error;
    return (data ?? []) as AppointmentSummary[];
}

export async function findActiveAppointmentForPatients(
    clinicId: string,
    patientIds: string[]
): Promise<AppointmentSummary | null> {
    const appointments = await findActiveAppointmentsForPatients(clinicId, patientIds, 1);
    return appointments[0] ?? null;
}

async function resolvePatientAndActiveAppointments(clinicId: string, fromPhone: string): Promise<{
    patientId: string;
    resolution: AppointmentResolution;
    appointment: AppointmentSummary | null;
    appointments: AppointmentSummary[];
}> {
    const phoneCandidates = buildPhoneCandidates(fromPhone);

    const { data: matchedPatients, error: lookupErr } = await supabase
        .from("patients")
        .select("id, phone_e164")
        .eq("clinic_id", clinicId)
        .in("phone_e164", phoneCandidates);

    if (lookupErr) throw lookupErr;

    if (matchedPatients && matchedPatients.length > 0) {
        const patientIds = matchedPatients.map((p) => p.id);
        const appointments = await findActiveAppointmentsForPatients(clinicId, patientIds, 5);

        if (appointments.length === 1) {
            return {
                patientId: appointments[0].patient_id,
                resolution: "single",
                appointment: appointments[0],
                appointments,
            };
        }

        if (appointments.length > 1) {
            const exactMatch = matchedPatients.find((p) => p.phone_e164 === fromPhone);
            return {
                patientId: exactMatch?.id ?? appointments[0].patient_id,
                resolution: "multiple",
                appointment: null,
                appointments,
            };
        }

        const exactMatch = matchedPatients.find((p) => p.phone_e164 === fromPhone);
        return {
            patientId: exactMatch?.id ?? matchedPatients[0].id,
            resolution: "none",
            appointment: null,
            appointments: [],
        };
    }

    const { data: patient, error: patientErr } = await supabase
        .from("patients")
        .upsert(
            { clinic_id: clinicId, phone_e164: fromPhone },
            { onConflict: "clinic_id,phone_e164" }
        )
        .select("id")
        .single();

    if (patientErr || !patient) throw patientErr;

    const appointments = await findActiveAppointmentsForPatients(clinicId, [patient.id], 5);
    if (appointments.length === 1) {
        return {
            patientId: patient.id,
            resolution: "single",
            appointment: appointments[0],
            appointments,
        };
    }
    if (appointments.length > 1) {
        return {
            patientId: patient.id,
            resolution: "multiple",
            appointment: null,
            appointments,
        };
    }
    return {
        patientId: patient.id,
        resolution: "none",
        appointment: null,
        appointments: [],
    };
}

export async function isMessageDuplicate(whatsappMessageId: string): Promise<boolean> {
    const { data, error } = await supabase
        .from("messages_log")
        .select("id")
        .eq("whatsapp_message_id", whatsappMessageId)
        .maybeSingle();

    if (error) throw error;
    return Boolean(data);
}

export async function processInboundMessage(params: {
    phoneNumberId: string;
    whatsappMessageId: string;
    fromPhone: string;
    body: string;
    intent: IntentType;
    summary: string;
    rawPayload: unknown;
}) {
    const { data: clinic, error: clinicErr } = await supabase
        .from("clinics")
        .select("id, name, timezone")
        .eq("phone_number_id", params.phoneNumberId)
        .single();

    if (clinicErr || !clinic) {
        throw new Error(`Clínica no encontrada para phone_number_id=${params.phoneNumberId}`);
    }

    const { data: existingMsg, error: existingErr } = await supabase
        .from("messages_log")
        .select("id, patient_id, appointment_id, raw_payload")
        .eq("whatsapp_message_id", params.whatsappMessageId)
        .maybeSingle();

    if (existingErr) throw existingErr;

    if (existingMsg) {
        return {
            duplicate: true,
            clinicId: clinic.id,
            patientId: existingMsg.patient_id as string | null,
            appointmentId: existingMsg.appointment_id as string | null,
            messageLogId: existingMsg.id as string,
            rawPayload: existingMsg.raw_payload,
            transition: null as AppointmentTransition | null,
            replyContext: extractDeliveryMetadata(existingMsg.raw_payload)?.reply_context ?? null,
        };
    }

    const { patientId, resolution, appointment, appointments } =
        await resolvePatientAndActiveAppointments(clinic.id, params.fromPhone);

    if (resolution === "none") {
        console.warn(
            `[persistence] Sin turno activo para clinic=${clinic.id}, patient=${patientId}, phone=${params.fromPhone}`
        );
    } else if (resolution === "multiple") {
        console.warn(
            `[persistence] Múltiples turnos activos (${appointments.length}) para clinic=${clinic.id}, patient=${patientId}, phone=${params.fromPhone}; no se modifica ninguno automáticamente.`
        );
    }

    const transitionCheck =
        resolution === "single" && appointment
            ? validateAppointmentTransition(appointment.status, params.intent)
            : null;

    const replyContext: InboundReplyContext = {
        clinicName: clinic.name ?? null,
        clinicTimezone: clinic.timezone ?? null,
        resolution,
        appointmentStatus: appointment?.status ?? null,
        appointmentScheduledAt: appointment?.scheduled_at ?? null,
        candidateAppointments:
            resolution === "multiple"
                ? appointments.map((a) => ({
                      id: a.id,
                      status: a.status,
                      scheduled_at: a.scheduled_at,
                  }))
                : undefined,
        transitionReason: transitionCheck?.reason ?? null,
    };

    const initialPayload = withDeliveryMetadata(params.rawPayload, {
        status: "pending",
        attempts: 0,
        reply_context: replyContext,
        updated_at: new Date().toISOString(),
    });

    const { data: insertedMsg, error: msgErr } = await supabase
        .from("messages_log")
        .insert({
            clinic_id: clinic.id,
            patient_id: patientId,
            appointment_id: appointment?.id ?? null,
            direction: "inbound",
            whatsapp_message_id: params.whatsappMessageId,
            phone_e164: params.fromPhone,
            body: params.body,
            intent: params.intent,
            summary: params.summary,
            raw_payload: initialPayload,
        })
        .select("id")
        .single();

    if (msgErr) {
        if (msgErr.code === "23505") {
            return {
                duplicate: true,
                clinicId: clinic.id,
                patientId,
                appointmentId: appointment?.id ?? null,
                messageLogId: null as string | null,
                rawPayload: initialPayload,
                transition: null as AppointmentTransition | null,
                replyContext,
            };
        }
        throw msgErr;
    }

    let transition: AppointmentTransition | null = null;
    if (resolution === "single" && appointment && params.intent !== "OTHER") {
        if (transitionCheck?.allowed) {
            const { data: rpcData, error: rpcErr } = await supabase.rpc(
                "apply_appointment_intent",
                {
                    p_clinic_id: clinic.id,
                    p_appointment_id: appointment.id,
                    p_message_log_id: insertedMsg.id,
                    p_intent: params.intent,
                    p_summary: params.summary,
                }
            );
            if (rpcErr) throw rpcErr;
            transition = (rpcData?.[0] as AppointmentTransition) ?? null;

            if (transition) {
                replyContext.appointmentStatus = transition.new_status;
                if (!transition.changed && replyContext.transitionReason === "ok") {
                    replyContext.transitionReason =
                        transition.previous_status === transition.new_status
                            ? "already_in_status"
                            : "invalid_transition";
                }
            }
        } else {
            console.warn(
                `[persistence] Transición omitida para turno=${appointment.id} (estado=${appointment.status}, intent=${params.intent}, motivo=${transitionCheck?.reason ?? "unknown"}).`
            );
        }
    }

    return {
        duplicate: false,
        clinicId: clinic.id,
        patientId,
        appointmentId: appointment?.id ?? null,
        messageLogId: insertedMsg.id,
        rawPayload: initialPayload,
        transition,
        replyContext,
    };
}

export async function updateInboundDeliveryState(
    messageLogId: string,
    currentRawPayload: unknown,
    delivery: InboundDeliveryState
): Promise<Record<string, unknown>> {
    const updatedPayload = withDeliveryMetadata(currentRawPayload, delivery);
    const { error } = await supabase
        .from("messages_log")
        .update({ raw_payload: updatedPayload })
        .eq("id", messageLogId);

    if (error) throw error;
    return updatedPayload;
}

export async function logOutboundMessage(params: {
    clinicId: string;
    patientId: string;
    appointmentId: string | null;
    phoneE164: string;
    body: string;
    intent?: IntentType | null;
    summary?: string | null;
    whatsappMessageId?: string | null;
    rawPayload?: unknown;
}) {
    const { error } = await supabase.from("messages_log").insert({
        clinic_id: params.clinicId,
        patient_id: params.patientId,
        appointment_id: params.appointmentId,
        direction: "outbound",
        whatsapp_message_id: params.whatsappMessageId ?? null,
        phone_e164: params.phoneE164,
        body: params.body,
        intent: params.intent ?? null,
        summary: params.summary ?? null,
        raw_payload: params.rawPayload ?? null,
    });

    if (error) throw error;
}

export async function getRetryableInboundMessages(options?: {
    limit?: number;
    includeUntrackedLegacy?: boolean;
}): Promise<RetryableInboundMessage[]> {
    const now = Date.now();
    const windowStartIso = new Date(now - WHATSAPP_SERVICE_WINDOW_MS).toISOString();
    const limit = options?.limit ?? 50;

    const { data, error } = await supabase
        .from("messages_log")
        .select(`
            id,
            clinic_id,
            patient_id,
            appointment_id,
            phone_e164,
            intent,
            summary,
            raw_payload,
            created_at,
            clinics ( phone_number_id )
        `)
        .eq("direction", "inbound")
        .gte("created_at", windowStartIso)
        .order("created_at", { ascending: true })
        .limit(limit);

    if (error) throw error;

    const rows = (data ?? []) as unknown as Array<{
        id: string;
        clinic_id: string;
        patient_id: string | null;
        appointment_id: string | null;
        phone_e164: string;
        intent: IntentType | null;
        summary: string | null;
        raw_payload: unknown;
        created_at: string;
        clinics: { phone_number_id: string | null } | null;
    }>;

    const retryable: RetryableInboundMessage[] = [];

    for (const row of rows) {
        const phoneNumberId = row.clinics?.phone_number_id;
        if (!phoneNumberId || !row.patient_id) continue;

        const delivery = extractDeliveryMetadata(row.raw_payload);
        if (delivery) {
            if (
                delivery.status === "sent" ||
                delivery.status === "exhausted" ||
                delivery.status === "non_retryable" ||
                delivery.retryable === false
            ) {
                continue;
            }
            if (delivery.attempts >= MAX_OUTBOUND_ATTEMPTS) {
                continue;
            }
            if (delivery.status === "pending") {
                const updatedMs = Date.parse(delivery.updated_at);
                if (!Number.isNaN(updatedMs) && now - updatedMs < PENDING_GRACE_MS) {
                    continue;
                }
            }
            if (delivery.next_retry_at && Date.parse(delivery.next_retry_at) > now) {
                continue;
            }
        } else {
            if (!options?.includeUntrackedLegacy) {
                continue;
            }
            const { data: existingOutbound, error: outboundCheckErr } = await supabase
                .from("messages_log")
                .select("id")
                .eq("clinic_id", row.clinic_id)
                .eq("patient_id", row.patient_id)
                .eq("direction", "outbound")
                .gte("created_at", row.created_at)
                .limit(1)
                .maybeSingle();

            if (outboundCheckErr) throw outboundCheckErr;
            if (existingOutbound) continue;
        }

        retryable.push({
            id: row.id,
            clinic_id: row.clinic_id,
            phone_number_id: phoneNumberId,
            patient_id: row.patient_id,
            appointment_id: row.appointment_id,
            phone_e164: row.phone_e164,
            intent: row.intent ?? "OTHER",
            summary: row.summary,
            raw_payload: row.raw_payload,
            created_at: row.created_at,
            delivery,
        });
    }

    return retryable;
}
