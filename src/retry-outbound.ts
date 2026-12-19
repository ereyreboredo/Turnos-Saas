import "dotenv/config";
import { pathToFileURL } from "node:url";
import { retryPendingOutboundReplies } from "./services/outbound.js";

export async function runRetryOutbound() {
    const includeLegacy = process.argv.includes("--include-legacy");
    const summary = await retryPendingOutboundReplies({
        limit: 100,
        includeUntrackedLegacy: includeLegacy,
    });
    console.log(
        `Reintento finalizado -> revisados: ${summary.checked}, enviados: ${summary.sent}, fallidos: ${summary.failed}, no reintentables: ${summary.nonRetryable}`
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runRetryOutbound()
        .then(() => process.exit(0))
        .catch((err) => {
            console.error("Error ejecutando retry-outbound:", err);
            process.exit(1);
        });
}
