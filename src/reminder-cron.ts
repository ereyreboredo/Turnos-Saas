import "dotenv/config";
import { pathToFileURL } from "node:url";
import { supabase, logOutboundMessage } from "./services/persistence.js";
import {
    WhatsAppApiError,
    formatWhatsAppErrorLog,
    sendWhatsAppTemplate,
} from "./services/whatsapp.js";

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

const DEFAULT_REMINDER_TEMPLATE = "recordatorio_turno";
const DEFAULT_REMINDER_LANG = "es_AR";
const DEFAULT_TIMEZONE = "America/Argentina/Buenos_Aires";

export function getReminderTemplateConfig() {
    return {
        templateName: process.env.WHATSAPP_REMINDER_TEMPLATE?.trim() || DEFAULT_REMINDER_TEMPLATE,
        languageCode: process.env.WHATSAPP_REMINDER_LANG?.trim() || DEFAULT_REMINDER_LANG,
    };
}

export async function runDueReminders() {
    const now = new Date();
    const startHours = Number(process.env.REMINDER_WINDOW_START_HOURS || 23);
    const endHours = Number(process.env.REMINDER_WINDOW_END_HOURS || 24);
    const { templateName, languageCode } = getReminderTemplateConfig();

    // Ventana configurable (por defecto: turnos entre 23 y 24 horas desde ahora)
    const windowStart = new Date(now.getTime() + startHours * 60 * 60 * 1000).toISOString();
    const windowEnd = new Date(now.getTime() + endHours * 60 * 60 * 1000).toISOString();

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

        const fechaHoraFormatted = new Date(appt.scheduled_at).toLocaleString("es-AR", {
            weekday: "short",
            day: "2-digit",
            month: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            timeZone: clinic.timezone || DEFAULT_TIMEZONE,
        });

        const patientName = patient.full_name?.trim() || "Paciente";

        try {
            // Mensaje proactivo fuera de la ventana de 24 h: requiere plantilla aprobada en Meta
            // con 3 variables en el cuerpo: [nombre, clínica, fecha/hora]
            const sent = await sendWhatsAppTemplate({
                phoneNumberId: clinic.phone_number_id,
                toPhone: patient.phone_e164,
                templateName,
                languageCode,
                bodyParameters: [patientName, clinic.name, fechaHoraFormatted],
            });

            await logOutboundMessage({
                clinicId: clinic.id,
                patientId: patient.id,
                appointmentId: appt.id,
                phoneE164: patient.phone_e164,
                body: `Recordatorio enviado (plantilla=${templateName}) para ${fechaHoraFormatted}`,
                whatsappMessageId: sent.messageId ?? null,
                rawPayload: {
                    meta_response: sent.raw,
                    _template: { name: templateName, language: languageCode },
                },
            });

            console.log(`Recordatorio enviado a ${patientName} (${patient.phone_e164}) con plantilla ${templateName}`);
        } catch (err) {
            if (err instanceof WhatsAppApiError && !err.retryable) {
                console.error(
                    formatWhatsAppErrorLog(
                        err,
                        `turno=${appt.id} | phone=${patient.phone_e164}`
                    )
                );
            } else {
                console.error(`Falló el envío para turno ${appt.id}:`, err);
            }
        }
    }
}

// Permite ejecutarlo directo con: npx tsx src/reminder-cron.ts
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runDueReminders().then(() => process.exit(0));
}
