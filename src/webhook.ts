import "dotenv/config";
import crypto from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { classifyPatientReply } from "./classifier.js";
import {
    isMessageDuplicate,
    processInboundMessage,
    type IntentType,
} from "./services/persistence.js";
import {
    deliverInboundReply,
    retryPendingOutboundReplies,
    type RetrySummary,
} from "./services/outbound.js";

const RETRY_POLL_INTERVAL_MS = 60_000;
const MAX_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;

export interface IncomingTextMessage {
    phoneNumberId: string;
    whatsappMessageId: string;
    fromPhone: string;
    text: string;
    rawPayload: unknown;
}

class PayloadTooLargeError extends Error {
    constructor() {
        super("Payload demasiado grande");
        this.name = "PayloadTooLargeError";
    }
}

export function verifyMetaSignature(
    rawBody: Buffer,
    signatureHeader: string | string[] | undefined,
    appSecret: string
): boolean {
    if (!appSecret || typeof signatureHeader !== "string") {
        return false;
    }

    const prefix = "sha256=";
    if (!signatureHeader.startsWith(prefix)) {
        return false;
    }

    const receivedHex = signatureHeader.slice(prefix.length).trim();
    if (!/^[0-9a-f]{64}$/i.test(receivedHex)) {
        return false;
    }

    const expectedDigest = crypto
        .createHmac("sha256", appSecret)
        .update(rawBody)
        .digest();
    const receivedDigest = Buffer.from(receivedHex, "hex");

    if (expectedDigest.length !== receivedDigest.length) {
        return false;
    }

    return crypto.timingSafeEqual(expectedDigest, receivedDigest);
}

function readRawBody(req: http.IncomingMessage, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;

        req.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
                settled = true;
                req.destroy();
                reject(new PayloadTooLargeError());
                return;
            }
            chunks.push(buf);
        });

        req.on("end", () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks));
        });

        req.on("error", (err) => {
            if (settled) return;
            settled = true;
            reject(err);
        });
    });
}

export function extractIncomingTextMessages(payload: unknown): IncomingTextMessage[] {
    const messagesToProcess: IncomingTextMessage[] = [];
    const entries =
        payload && typeof payload === "object" && Array.isArray((payload as { entry?: unknown }).entry)
            ? (payload as { entry: unknown[] }).entry
            : [];

    for (const entry of entries) {
        const changes =
            entry && typeof entry === "object" && Array.isArray((entry as { changes?: unknown }).changes)
                ? (entry as { changes: unknown[] }).changes
                : [];

        for (const change of changes) {
            const value =
                change && typeof change === "object"
                    ? (change as { value?: Record<string, unknown> }).value
                    : undefined;
            const metadata = value?.metadata as { phone_number_id?: unknown } | undefined;
            const phoneNumberId =
                typeof metadata?.phone_number_id === "string" ? metadata.phone_number_id : undefined;
            const messages = Array.isArray(value?.messages) ? value.messages : [];

            for (const msg of messages) {
                const candidate = msg as {
                    type?: unknown;
                    from?: unknown;
                    id?: unknown;
                    text?: { body?: unknown };
                };
                if (
                    candidate?.type === "text" &&
                    phoneNumberId &&
                    typeof candidate.from === "string" &&
                    candidate.from &&
                    typeof candidate.text?.body === "string" &&
                    candidate.text.body &&
                    typeof candidate.id === "string" &&
                    candidate.id
                ) {
                    messagesToProcess.push({
                        phoneNumberId,
                        whatsappMessageId: candidate.id,
                        fromPhone: candidate.from,
                        text: candidate.text.body,
                        rawPayload: msg,
                    });
                }
            }
        }
    }

    return messagesToProcess;
}

export function createInFlightDeduplicator(
    checkDuplicate: (whatsappMessageId: string) => Promise<boolean> = isMessageDuplicate
) {
    const inFlightMessageIds = new Set<string>();

    return {
        async claim(whatsappMessageId: string): Promise<boolean> {
            // Reserva sincrónica antes de cualquier await para evitar carreras concurrentes
            if (inFlightMessageIds.has(whatsappMessageId)) {
                return false;
            }
            inFlightMessageIds.add(whatsappMessageId);

            try {
                const duplicate = await checkDuplicate(whatsappMessageId);
                if (duplicate) {
                    inFlightMessageIds.delete(whatsappMessageId);
                    return false;
                }
                return true;
            } catch (err) {
                inFlightMessageIds.delete(whatsappMessageId);
                throw err;
            }
        },
        release(whatsappMessageId: string): void {
            inFlightMessageIds.delete(whatsappMessageId);
        },
        size(): number {
            return inFlightMessageIds.size;
        },
    };
}

async function handleIncomingMessage(params: IncomingTextMessage) {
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
        replyContext: result.replyContext,
    });

    if (!delivery.sent && !delivery.skipped) {
        if (delivery.retryable === false) {
            console.error(
                `[webhook] Envío detenido sin reintento para inbound=${result.messageLogId} (categoría=${delivery.errorCategory ?? "non_retryable"})`
            );
        } else {
            console.error(
                `Error enviando respuesta (quedó en cola de reintento para inbound=${result.messageLogId}): ${delivery.error}`
            );
        }
    }
}

export interface WebhookServerDeps {
    getAppSecret?: () => string | undefined;
    getVerifyToken?: () => string | undefined;
    checkDuplicate?: (whatsappMessageId: string) => Promise<boolean>;
    handleMessage?: (msg: IncomingTextMessage) => Promise<void>;
}

export function createWebhookServer(deps?: WebhookServerDeps) {
    const getAppSecret = deps?.getAppSecret ?? (() => process.env.APP_SECRET);
    const getVerifyToken = deps?.getVerifyToken ?? (() => process.env.META_VERIFY_TOKEN);
    const deduplicator = createInFlightDeduplicator(deps?.checkDuplicate ?? isMessageDuplicate);
    const handleMessage = deps?.handleMessage ?? handleIncomingMessage;

    return http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

        // Verificación inicial del Webhook de Meta
        if (req.method === "GET" && url.pathname === "/webhook") {
            const mode = url.searchParams.get("hub.mode");
            const token = url.searchParams.get("hub.verify_token");
            const challenge = url.searchParams.get("hub.challenge");
            const verifyToken = getVerifyToken();

            if (mode === "subscribe" && verifyToken && token === verifyToken) {
                res.writeHead(200, { "Content-Type": "text/plain" });
                return res.end(challenge ?? "");
            }
            res.writeHead(403);
            return res.end("Forbidden");
        }

        // Recepción de eventos de WhatsApp
        if (req.method === "POST" && url.pathname === "/webhook") {
            let rawBody: Buffer;
            try {
                rawBody = await readRawBody(req);
            } catch (err) {
                if (err instanceof PayloadTooLargeError) {
                    res.writeHead(413, { "Content-Type": "application/json" });
                    return res.end(JSON.stringify({ error: "Payload too large" }));
                }
                console.error("[webhook] Error leyendo raw body:", err);
                res.writeHead(400, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ error: "Invalid request body" }));
            }

            const appSecret = getAppSecret();
            if (!appSecret) {
                console.error(
                    "[ALERTA][webhook] Falta APP_SECRET en el entorno; se rechaza el payload por seguridad."
                );
                res.writeHead(500, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ error: "Webhook misconfigured" }));
            }

            if (!verifyMetaSignature(rawBody, req.headers["x-hub-signature-256"], appSecret)) {
                console.warn("[webhook] Firma X-Hub-Signature-256 inválida o ausente.");
                res.writeHead(401, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ error: "Invalid signature" }));
            }

            let payload: unknown;
            try {
                payload = JSON.parse(rawBody.toString("utf8"));
            } catch {
                res.writeHead(400, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ error: "Invalid JSON" }));
            }

            const incomingMessages = extractIncomingTextMessages(payload);
            const claimedMessages: IncomingTextMessage[] = [];

            try {
                for (const msg of incomingMessages) {
                    const claimed = await deduplicator.claim(msg.whatsappMessageId);
                    if (claimed) {
                        claimedMessages.push(msg);
                    }
                }
            } catch (err) {
                for (const msg of claimedMessages) {
                    deduplicator.release(msg.whatsappMessageId);
                }
                console.error("[webhook] Error verificando deduplicación:", err);
                res.writeHead(500, { "Content-Type": "application/json" });
                return res.end(JSON.stringify({ error: "Deduplication check failed" }));
            }

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ received: true }));

            if (claimedMessages.length > 0) {
                void (async () => {
                    for (const msg of claimedMessages) {
                        try {
                            await handleMessage(msg);
                        } catch (err) {
                            console.error(
                                `[webhook] Error procesando mensaje ${msg.whatsappMessageId}:`,
                                err
                            );
                        } finally {
                            deduplicator.release(msg.whatsappMessageId);
                        }
                    }
                })();
            }
            return;
        }

        res.writeHead(404);
        res.end("Not found");
    });
}

export function startRetryScheduler(options?: {
    intervalMs?: number;
    runCycle?: () => Promise<RetrySummary>;
}) {
    const intervalMs = options?.intervalMs ?? RETRY_POLL_INTERVAL_MS;
    const runCycle = options?.runCycle ?? retryPendingOutboundReplies;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let running = false;

    const scheduleNext = () => {
        if (stopped) return;
        timer = setTimeout(() => {
            void tick();
        }, intervalMs);
        timer.unref();
    };

    const tick = async () => {
        if (stopped || running) {
            return;
        }
        running = true;
        try {
            const summary = await runCycle();
            if (summary.checked > 0) {
                console.log(
                    `[retry-outbound] Revisados: ${summary.checked}, enviados: ${summary.sent}, fallidos: ${summary.failed}, no reintentables: ${summary.nonRetryable}`
                );
            }
        } catch (err) {
            console.error("[retry-outbound] Error en ciclo de reintento:", err);
        } finally {
            running = false;
            scheduleNext();
        }
    };

    scheduleNext();

    return {
        stop() {
            stopped = true;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        },
    };
}

export function startWebhookServer() {
    const server = createWebhookServer();
    startRetryScheduler();

    const PORT = process.env.PORT || 3000;
    server.listen(PORT, () => {
        console.log(`Servidor webhook escuchando en puerto ${PORT}`);
    });
    return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    startWebhookServer();
}
