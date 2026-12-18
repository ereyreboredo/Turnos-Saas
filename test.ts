import "dotenv/config";
import { createClient } from "@supabase/supabase-js";
import { classifyPatientReply } from "./src/classifier.js";

const supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

async function probar() {
    console.log("1. Probando conexión a Supabase...");
    const { data, error } = await supabase.from("businesses").select("*").limit(1);
    if (error) {
        console.error("Error en Supabase:", error.message);
        return;
    }
    console.log("Supabase OK! Negocios encontrados:", data.length);

    console.log("\n2. Probando Gemini...");
    const mensajePaciente = "Uy disculpa, se me complicó en el trabajo, podemos pasarlo al viernes?";
    const resultado = await classifyPatientReply(mensajePaciente);
    console.log("Mensaje:", mensajePaciente);
    console.log("Clasificación de la IA:", resultado);
}

probar();
