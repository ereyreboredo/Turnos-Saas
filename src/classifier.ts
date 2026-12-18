import { GoogleGenAI, Type, Schema } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export type AppointmentIntent = "CONFIRM" | "CANCEL" | "RESCHEDULE" | "OTHER";

export interface ClassificationResult {
    intent: AppointmentIntent;
    normalized_note: string;
}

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

export async function classifyPatientReply(
    messageText: string
): Promise<ClassificationResult> {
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
}
