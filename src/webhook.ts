import "dotenv/config";
import http from "node:http";
import { classifyPatientReply } from "./classifier.js";
import {
    isMessageDuplicate,
    processInboundMessage,
    logOutboundMessage,
    type IntentType,
} from "./services/persistence.js";
import { sendWhatsAppText } from "./services/whatsapp.js";

function buildReplyText(intent: IntentType): string {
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

async function handleIncomingMessage(params: {
    phoneNumberId: string;
    whatsappMessageId: string;
    fromPhone: string;
    text: string;
    rawPayload: unknown;
}) {
    if (await isMessageDuplicate(params.whatsappMessageId)) {
        return;
    }

    const classification = await classifyPatientReply(params.text);
    const intent = classification.intent as IntentType;
    const summary = classification.normalized_note;

    console.log(`[${params.fromPhone}] "${params.text}" -> ${intent} (${summary})`);

    const result = await processInboundMessage({
        phoneNumberId: params.phoneNumberId,
        whatsappMessageId: params.whatsappMessageId,
        fromPhone: params.fromPhone,
        body: params.text,
        intent,
        summary,
        rawPayload: params.rawPayload,
    });

    if (result.duplicate || !result.patientId) {
        return;
    }

    if (result.transition?.changed) {
        console.log(
            `Turno ${result.transition.appointment_id}: ${result.transition.previous_status} -> ${result.transition.new_status}`
        );
    }

    const replyText = buildReplyText(intent);
    const sent = await sendWhatsAppText({
        phoneNumberId: params.phoneNumberId,
        toPhone: params.fromPhone,
        text: replyText,
    });

    await logOutboundMessage({
        clinicId: result.clinicId,
        patientId: result.patientId,
        appointmentId: result.appointmentId,
        phoneE164: params.fromPhone,
        body: replyText,
        whatsappMessageId: sent.messageId ?? null,
        rawPayload: sent.raw,
    });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);

    // Verificación inicial del Webhook de Meta
    if (req.method === "GET" && url.pathname === "/webhook") {
        const mode = url.searchParams.get("hub.mode");
        const token = url.searchParams.get("hub.verify_token");
        const challenge = url.searchParams.get("hub.challenge");

        if (mode === "subscribe" && token === process.env.META_VERIFY_TOKEN) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end(challenge);
        }
        res.writeHead(403);
        return res.end("Forbidden");
    }

    // Recepción de eventos de WhatsApp
    if (req.method === "POST" && url.pathname === "/webhook") {
        let rawBody = "";
        req.on("data", (chunk) => (rawBody += chunk));
        req.on("end", async () => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ received: true }));

            try {
                const payload = JSON.parse(rawBody);
                const entries = payload?.entry ?? [];

                for (const entry of entries) {
                    const changes = entry?.changes ?? [];
                    for (const change of changes) {
                        const value = change?.value;
                        const phoneNumberId: string | undefined = value?.metadata?.phone_number_id;
                        const messages = value?.messages ?? [];

                        for (const msg of messages) {
                            if (msg?.type === "text" && phoneNumberId && msg?.from && msg?.text?.body && msg?.id) {
                                await handleIncomingMessage({
                                    phoneNumberId,
                                    whatsappMessageId: msg.id,
                                    fromPhone: msg.from,
                                    text: msg.text.body,
                                    rawPayload: msg,
                                });
                            }
                        }
                    }
                }
            } catch (err) {
                console.error("Error procesando webhook:", err);
            }
        });
        return;
    }

    res.writeHead(404);
    res.end("Not found");
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Servidor webhook escuchando en puerto ${PORT}`);
});
