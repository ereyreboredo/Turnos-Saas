import "dotenv/config";
import { pathToFileURL } from "node:url";
import { supabase, logOutboundMessage } from "./services/persistence.js";
import { sendWhatsAppTemplate } from "./services/whatsapp.js";

interface AppointmentRow {
    id: string;
    scheduled_at: string;
    clinics: {
        id: string;
        name: string;
        phone_number_id: string | null;
        timezone: string | null;
        subscription_status: string;
    } | null;
    patients: {
        id: string;
        full_name: string | null;
        phone_e164: string;
    } | null;
}

export async function runDueReminders() {
    const now = new Date();
    // Ventana de ejemplo: turnos que empiezan entre 23 y 24 horas desde ahora
    const windowStart = new Date(now.getTime() + 23 * 60 * 60 * 1000).toISOString();
    const windowEnd = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();

    const { data, error } = await supabase
        .from("appointments")
        .select(`
            id,
            scheduled_at,
            clinics ( id, name, phone_number_id, timezone, subscription_status ),
            patients ( id, full_name, phone_e164 )
        `)
        .eq("status", "pending_confirmation")
        .gte("scheduled_at", windowStart)
        .lte("scheduled_at", windowEnd);

    if (error) {
        console.error("Error consultando turnos pendientes:", error.message);
        return;
    }

    const rows = (data ?? []) as unknown as AppointmentRow[];

    for (const appt of rows) {
        const clinic = appt.clinics;
        const patient = appt.patients;

        if (!clinic?.phone_number_id || !patient?.phone_e164) continue;
        if (!["trial", "active"].includes(clinic.subscription_status)) continue;

        const { data: alreadyReminded, error: logCheckErr } = await supabase
            .from("messages_log")
            .select("id")
            .eq("appointment_id", appt.id)
            .eq("direction", "outbound")
            .limit(1)
            .maybeSingle();

        if (logCheckErr) {
            console.error(`Error verificando recordatorios previos para turno ${appt.id}:`, logCheckErr.message);
            continue;
        }
        if (alreadyReminded) continue;

        const horaFormatted = new Date(appt.scheduled_at).toLocaleTimeString("es-AR", {
            hour: "2-digit",
            minute: "2-digit",
            timeZone: clinic.timezone || "America/Argentina/Buenos_Aires",
        });

        const patientName = patient.full_name?.trim() || "Paciente";

        try {
            // Requiere una plantilla aprobada en Meta, ej: "recordatorio_turno" con 3 variables
            const sent = await sendWhatsAppTemplate({
                phoneNumberId: clinic.phone_number_id,
                toPhone: patient.phone_e164,
                templateName: "recordatorio_turno",
                bodyParameters: [patientName, clinic.name, horaFormatted],
            });

            await logOutboundMessage({
                clinicId: clinic.id,
                patientId: patient.id,
                appointmentId: appt.id,
                phoneE164: patient.phone_e164,
                body: `Recordatorio enviado para las ${horaFormatted}`,
                whatsappMessageId: sent.messageId ?? null,
                rawPayload: sent.raw,
            });

            console.log(`Recordatorio enviado a ${patientName} (${patient.phone_e164})`);
        } catch (err) {
            console.error(`Falló el envío para turno ${appt.id}:`, err);
        }
    }
}

// Permite ejecutarlo directo con: npx tsx src/reminder-cron.ts
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runDueReminders().then(() => process.exit(0));
}
