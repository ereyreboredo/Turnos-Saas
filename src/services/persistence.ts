import { createClient } from "@supabase/supabase-js";

export const supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export type IntentType = "CONFIRM" | "CANCEL" | "RESCHEDULE" | "OTHER";

export interface AppointmentTransition {
    appointment_id: string;
    previous_status: string;
    new_status: string;
    changed: boolean;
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

    const { data: patient, error: patientErr } = await supabase
        .from("patients")
        .upsert(
            { clinic_id: clinic.id, phone_e164: params.fromPhone },
            { onConflict: "clinic_id,phone_e164" }
        )
        .select("id")
        .single();

    if (patientErr || !patient) throw patientErr;

    const { data: appointment } = await supabase
        .from("appointments")
        .select("id, status, scheduled_at")
        .eq("clinic_id", clinic.id)
        .eq("patient_id", patient.id)
        .in("status", ["pending_confirmation", "confirmed", "reschedule_requested"])
        .order("scheduled_at", { ascending: true })
        .limit(1)
        .maybeSingle();

    const { data: existingMsg } = await supabase
        .from("messages_log")
        .select("id, appointment_id")
        .eq("whatsapp_message_id", params.whatsappMessageId)
        .maybeSingle();

    if (existingMsg) {
        return {
            duplicate: true,
            clinicId: clinic.id,
            patientId: patient.id,
            appointmentId: existingMsg.appointment_id,
            transition: null as AppointmentTransition | null,
        };
    }

    const { data: insertedMsg, error: msgErr } = await supabase
        .from("messages_log")
        .insert({
            clinic_id: clinic.id,
            patient_id: patient.id,
            appointment_id: appointment?.id ?? null,
            direction: "inbound",
            whatsapp_message_id: params.whatsappMessageId,
            phone_e164: params.fromPhone,
            body: params.body,
            intent: params.intent,
            summary: params.summary,
            raw_payload: params.rawPayload,
        })
        .select("id")
        .single();

    if (msgErr) throw msgErr;

    let transition: AppointmentTransition | null = null;
    if (appointment && params.intent !== "OTHER") {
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
    }

    return {
        duplicate: false,
        clinicId: clinic.id,
        patientId: patient.id,
        appointmentId: appointment?.id ?? null,
        transition,
    };
}

export async function logOutboundMessage(params: {
    clinicId: string;
    patientId: string;
    appointmentId: string | null;
    phoneE164: string;
    body: string;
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
        raw_payload: params.rawPayload ?? null,
    });

    if (error) throw error;
}
