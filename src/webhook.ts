import "dotenv/config";
import http from "node:http";
import { classifyPatientReply } from "./classifier.js";
import {
    isMessageDuplicate,
    processInboundMessage,
    type IntentType,
} from "./services/persistence.js";
import {
    deliverInboundReply,
    retryPendingOutboundReplies,
} from "./services/outbound.js";

const RETRY_POLL_INTERVAL_MS = 60_000;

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

    if (result.duplicate || !result.patientId || !result.messageLogId) {
        return;
    }

    if (result.transition?.changed) {
        console.log(
            `Turno ${result.transition.appointment_id}: ${result.transition.previous_status} -> ${result.transition.new_status}`
        );
    }

    const delivery = await deliverInboundReply({
        messageLogId: result.messageLogId,
        clinicId: result.clinicId,
        phoneNumberId: params.phoneNumberId,
        patientId: result.patientId,
        appointmentId: result.appointmentId,
        toPhone: params.fromPhone,
        intent,
        summary,
        rawPayload: result.rawPayload,
    });

    if (!delivery.sent) {
        console.error(
            `Error enviando respuesta (quedó en cola de reintento para inbound=${result.messageLogId}): ${delivery.error}`
        );
    }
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

const retryTimer = setInterval(async () => {
    try {
        const summary = await retryPendingOutboundReplies();
        if (summary.checked > 0) {
            console.log(
                `[retry-outbound] Revisados: ${summary.checked}, enviados: ${summary.sent}, fallidos: ${summary.failed}`
            );
        }
    } catch (err) {
        console.error("[retry-outbound] Error en ciclo de reintento:", err);
    }
}, RETRY_POLL_INTERVAL_MS);
retryTimer.unref();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Servidor webhook escuchando en puerto ${PORT}`);
});
