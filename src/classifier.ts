import { ApiError, GoogleGenAI, Type, Schema } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const GEMINI_RETRY_DELAYS_MS = [500, 1500];
const RETRYABLE_STATUS_CODES = new Set([429, 503]);

export type AppointmentIntent = "CONFIRM" | "CANCEL" | "RESCHEDULE" | "OTHER";

export interface ClassificationResult {
    intent: AppointmentIntent;
    normalized_note: string;
}

const TEMPORAL_AI_FALLBACK: ClassificationResult = {
    intent: "OTHER",
    normalized_note: "No se pudo clasificar por error temporal de IA.",
};

const classificationSchema: Schema = {
    type: Type.OBJECT,
    properties: {
        intent: {
            type: Type.STRING,
            enum: ["CONFIRM", "CANCEL", "RESCHEDULE", "OTHER"],
            description:
                "CONFIRM si el paciente confirma su asistencia; CANCEL si cancela o dice que no va; RESCHEDULE si pide cambiar día u horario; OTHER si pregunta otra cosa o es ambiguo.",
        },
        normalized_note: {
            type: Type.STRING,
            description:
                "Resumen breve de hasta 12 palabras en español rioplatense neutro sobre lo que pidió o comentó el paciente.",
        },
    },
    required: ["intent", "normalized_note"],
};

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getGeminiErrorStatus(err: unknown): number | null {
    if (err instanceof ApiError) {
        return err.status;
    }
    if (err && typeof err === "object") {
        const record = err as Record<string, unknown>;
        if (typeof record.status === "number") return record.status;
        if (typeof record.statusCode === "number") return record.statusCode;
        if (record.error && typeof record.error === "object") {
            const nested = record.error as Record<string, unknown>;
            if (typeof nested.code === "number") return nested.code;
        }
    }
    if (err instanceof Error) {
        const match = err.message.match(/\b(429|503)\b/);
        if (match) return Number(match[1]);
    }
    return null;
}

function isRetryableGeminiError(err: unknown): boolean {
    const status = getGeminiErrorStatus(err);
    return status !== null && RETRYABLE_STATUS_CODES.has(status);
}

export async function classifyPatientReply(
    messageText: string
): Promise<ClassificationResult> {
    for (let attempt = 0; attempt <= GEMINI_RETRY_DELAYS_MS.length; attempt++) {
        try {
            const response = await ai.models.generateContent({
                model: "gemini-3.5-flash-lite",
                contents: `Analizá la respuesta de un paciente sobre su turno en un consultorio odontológico o centro de estética.\nMensaje del paciente: "${messageText}"`,
                config: {
                    systemInstruction:
                        "Sos un clasificador preciso de respuestas de pacientes. Respondé únicamente según el schema JSON solicitado, sin inventar datos que no estén en el mensaje.",
                    responseMimeType: "application/json",
                    responseSchema: classificationSchema,
                    temperature: 0.1,
                },
            });

            if (!response.text) {
                return { intent: "OTHER", normalized_note: "Sin respuesta interpretable" };
            }

            return JSON.parse(response.text) as ClassificationResult;
        } catch (err) {
            if (!isRetryableGeminiError(err)) {
                throw err;
            }

            if (attempt < GEMINI_RETRY_DELAYS_MS.length) {
                const delayMs = GEMINI_RETRY_DELAYS_MS[attempt];
                console.warn(
                    `[classifier] Error temporal de Gemini (${getGeminiErrorStatus(err)}), reintentando en ${delayMs}ms...`
                );
                await sleep(delayMs);
                continue;
            }

            console.error(
                "[classifier] Gemini siguió fallando tras los reintentos; usando fallback:",
                err
            );
            return TEMPORAL_AI_FALLBACK;
        }
    }

    return TEMPORAL_AI_FALLBACK;
}
