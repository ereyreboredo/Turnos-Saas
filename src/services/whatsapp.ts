const GRAPH_API_VERSION = "v21.0";
const TRANSIENT_RETRY_DELAYS_MS = [500, 1500];

export type WhatsAppErrorCategory =
    | "auth_expired"
    | "sandbox_recipient"
    | "non_retryable"
    | "transient";

export interface WhatsAppSendResult {
    messageId?: string;
    raw: unknown;
}

export class WhatsAppApiError extends Error {
    readonly status: number | null;
    readonly code: number | null;
    readonly category: WhatsAppErrorCategory;
    readonly retryable: boolean;
    readonly raw: unknown;

    constructor(params: {
        message: string;
        status: number | null;
        code?: number | null;
        category?: WhatsAppErrorCategory;
        retryable: boolean;
        raw?: unknown;
    }) {
        super(params.message);
        this.name = "WhatsAppApiError";
        this.status = params.status;
        this.code = params.code ?? null;
        this.category =
            params.category ?? classifyWhatsAppError(params.status, this.code).category;
        this.retryable = params.retryable;
        this.raw = params.raw ?? null;
    }
}

export function classifyWhatsAppError(
    status: number | null,
    code: number | null
): { category: WhatsAppErrorCategory; retryable: boolean } {
    if (status === 401 || code === 190) {
        return { category: "auth_expired", retryable: false };
    }
    if (code === 131030) {
        return { category: "sandbox_recipient", retryable: false };
    }
    if (status === null || status === 429 || status >= 500) {
        return { category: "transient", retryable: true };
    }
    return { category: "non_retryable", retryable: false };
}

export function formatWhatsAppErrorLog(err: WhatsAppApiError, context?: string): string {
    const ctx = context ? ` | ${context}` : "";
    const meta = `status=${err.status ?? "none"} | code=${err.code ?? "none"}`;

    switch (err.category) {
        case "auth_expired":
            return `[ALERTA][WhatsApp][401] Token de Meta vencido o inválido (no se reintentará)${ctx} | ${meta}: ${err.message}`;
        case "sandbox_recipient":
            return `[ALERTA][WhatsApp][131030] Número no habilitado en sandbox de Meta (no se reintentará)${ctx} | ${meta}: ${err.message}`;
        case "non_retryable":
            return `[ALERTA][WhatsApp][NO_REINTENTABLE] Error permanente de Meta (no se reintentará)${ctx} | ${meta}: ${err.message}`;
        default:
            return `[WhatsApp][TEMPORAL] Error reintentable de Meta${ctx} | ${meta}: ${err.message}`;
    }
}

function getAccessToken(): string {
    const token = process.env.META_ACCESS_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN;
    if (!token) {
        throw new WhatsAppApiError({
            message: "Falta META_ACCESS_TOKEN (o WHATSAPP_ACCESS_TOKEN) en el entorno",
            status: 401,
            category: "auth_expired",
            retryable: false,
        });
    }
    return token;
}

function normalizeOutboundPhone(phone: string): string {
    const digits = phone.replace(/\D/g, "");
    // En Argentina, Meta Sandbox suele autorizar el número sin el "9" móvil (54 + 10 dígitos) aunque el webhook envíe 549...
    if (process.env.WHATSAPP_KEEP_AR_9 !== "true" && /^549\d{10}$/.test(digits)) {
        return `54${digits.slice(3)}`;
    }
    return digits;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseMetaError(errorText: string): { code: number | null; raw: unknown } {
    try {
        const parsed = JSON.parse(errorText);
        const code = typeof parsed?.error?.code === "number" ? parsed.error.code : null;
        return { code, raw: parsed };
    } catch {
        return { code: null, raw: errorText };
    }
}

async function sendWhatsAppPayload(
    phoneNumberId: string,
    payload: Record<string, unknown>,
    contextLabel: string
): Promise<WhatsAppSendResult> {
    const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneNumberId}/messages`;
    const accessToken = getAccessToken();

    for (let attempt = 0; attempt <= TRANSIENT_RETRY_DELAYS_MS.length; attempt++) {
        try {
            const res = await fetch(url, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(payload),
            });

            if (res.ok) {
                const raw = await res.json();
                return {
                    messageId: raw?.messages?.[0]?.id as string | undefined,
                    raw,
                };
            }

            const errorText = await res.text();
            const parsed = parseMetaError(errorText);
            const { category, retryable } = classifyWhatsAppError(res.status, parsed.code);
            const err = new WhatsAppApiError({
                message: `Error enviando ${contextLabel} WhatsApp (${res.status}): ${errorText}`,
                status: res.status,
                code: parsed.code,
                category,
                retryable,
                raw: parsed.raw,
            });

            if (!retryable || attempt === TRANSIENT_RETRY_DELAYS_MS.length) {
                throw err;
            }
        } catch (err) {
            if (err instanceof WhatsAppApiError) {
                if (!err.retryable || attempt === TRANSIENT_RETRY_DELAYS_MS.length) {
                    throw err;
                }
            } else if (attempt === TRANSIENT_RETRY_DELAYS_MS.length) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new WhatsAppApiError({
                    message: `Error de red enviando ${contextLabel} WhatsApp: ${msg}`,
                    status: null,
                    category: "transient",
                    retryable: true,
                    raw: msg,
                });
            }
        }

        await sleep(TRANSIENT_RETRY_DELAYS_MS[attempt]);
    }

    throw new WhatsAppApiError({
        message: `Error inesperado enviando ${contextLabel} WhatsApp`,
        status: null,
        category: "transient",
        retryable: true,
    });
}

export async function sendWhatsAppTemplate(params: {
    phoneNumberId: string;
    toPhone: string;
    templateName: string;
    languageCode?: string;
    bodyParameters: string[];
}): Promise<WhatsAppSendResult> {
    const payload = {
        messaging_product: "whatsapp",
        to: normalizeOutboundPhone(params.toPhone),
        type: "template",
        template: {
            name: params.templateName,
            language: { code: params.languageCode ?? "es_AR" },
            components: [
                {
                    type: "body",
                    parameters: params.bodyParameters.map((text) => ({
                        type: "text",
                        text,
                    })),
                },
            ],
        },
    };

    return sendWhatsAppPayload(params.phoneNumberId, payload, "template");
}

export async function sendWhatsAppText(params: {
    phoneNumberId: string;
    toPhone: string;
    text: string;
}): Promise<WhatsAppSendResult> {
    const payload = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeOutboundPhone(params.toPhone),
        type: "text",
        text: { body: params.text },
    };

    return sendWhatsAppPayload(params.phoneNumberId, payload, "texto");
}
