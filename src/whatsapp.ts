const GRAPH_API_VERSION = "v21.0";

export interface WhatsAppSendResult {
    messageId?: string;
    raw: unknown;
}

function getAccessToken(): string {
    const token = process.env.META_ACCESS_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN;
    if (!token) {
        throw new Error("Falta META_ACCESS_TOKEN (o WHATSAPP_ACCESS_TOKEN) en el entorno");
    }
    return token;
}

export async function sendWhatsAppTemplate(params: {
    phoneNumberId: string;
    toPhone: string;
    templateName: string;
    languageCode?: string;
    bodyParameters: string[];
}): Promise<WhatsAppSendResult> {
    const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${params.phoneNumberId}/messages`;

    const payload = {
        messaging_product: "whatsapp",
        to: params.toPhone,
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

    const res = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${getAccessToken()}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
    });

    if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`Error enviando template WhatsApp (${res.status}): ${errorText}`);
    }

    const raw = await res.json();
    return {
        messageId: raw?.messages?.[0]?.id as string | undefined,
        raw,
    };
}

export async function sendWhatsAppText(params: {
    phoneNumberId: string;
    toPhone: string;
    text: string;
}): Promise<WhatsAppSendResult> {
    const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${params.phoneNumberId}/messages`;

    const payload = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: params.toPhone,
        type: "text",
        text: { body: params.text },
    };

    const res = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${getAccessToken()}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
    });

    if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`Error enviando texto WhatsApp (${res.status}): ${errorText}`);
    }

    const raw = await res.json();
    return {
        messageId: raw?.messages?.[0]?.id as string | undefined,
        raw,
    };
}
