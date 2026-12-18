import "dotenv/config";
import { createClient } from "@supabase/supabase-js";
import { sendWhatsAppTemplate } from "./whatsapp.js";

const supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

interface AppointmentRow {
    id: string;
    starts_at: string;
    businesses: {
        name: string;
        phone_number_id: string | null;
        subscription_status: string;
    } | null;
    customers: {
        full_name: string;
        phone: string;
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
      starts_at,
      businesses ( name, phone_number_id, subscription_status ),
      customers ( full_name, phone )
    `)
        .eq("status", "pending")
        .gte("starts_at", windowStart)
        .lte("starts_at", windowEnd);

    if (error) {
        console.error("Error consultando turnos pendientes:", error.message);
        return;
    }

    const rows = (data ?? []) as unknown as AppointmentRow[];

    for (const appt of rows) {
        const biz = appt.businesses;
        const cust = appt.customers;

        if (!biz?.phone_number_id || !cust?.phone) continue;
        if (!["trial", "active"].includes(biz.subscription_status)) continue;

        const horaFormatted = new Date(appt.starts_at).toLocaleTimeString("es-AR", {
            hour: "2-digit",
            minute: "2-digit",
            timeZone: "America/Argentina/Buenos_Aires",
        });

        try {
            // Requiere una plantilla aprobada en Meta, ej: "recordatorio_turno" con 3 variables
            await sendWhatsAppTemplate({
                phoneNumberId: biz.phone_number_id,
                toPhone: cust.phone,
                templateName: "recordatorio_turno",
                bodyParameters: [cust.full_name, biz.name, horaFormatted],
            });

            await supabase
                .from("appointments")
                .update({ status: "reminder_sent", updated_at: new Date().toISOString() })
                .eq("id", appt.id);

            await supabase.from("messages_log").insert({
                appointment_id: appt.id,
                direction: "outbound",
                raw_text: `Recordatorio enviado para las ${horaFormatted}`,
            });

            console.log(`Recordatorio enviado a ${cust.full_name} (${cust.phone})`);
        } catch (err) {
            console.error(`Falló el envío para turno ${appt.id}:`, err);
        }
    }
}

// Permite ejecutarlo directo con: npx tsx src/reminder-cron.ts
if (import.meta.url === `file://${process.argv[1]}`) {
    runDueReminders().then(() => process.exit(0));
}
