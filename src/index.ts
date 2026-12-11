import Innertube from "youtubei.js";
import { ytdlDebugger } from "./Debugger";
import { ClientList, createAdaptiveStreamMultiStep } from "./AdaptiveStream";
import { createSabrStream } from "./ServerAbr";

export * from "./ServerAbr";
export * from "./BotGuard";
export * from "./Debugger";
export * from "./AdaptiveStream";

export async function downloadMultiStep(innertube: Innertube, videoId: string, adaptiveClientList?: ClientList, prio: "adaptive" | "SABR" = "adaptive") {
    const sabr = () => {
        ytdlDebugger.debug("Attempting to stream using the SABR protocol...");
        return createSabrStream(innertube, videoId);
    };
    const adaptive = () => {
        ytdlDebugger.debug("Attempting to use adaptive formats to download video.");
        return createAdaptiveStreamMultiStep(innertube, videoId, adaptiveClientList);
    };
    const [first, second] = prio === "SABR" ? [sabr, adaptive] : [adaptive, sabr];

    let firstError: unknown;
    try {
        return await first();
    } catch (err) {
        firstError = err;
        ytdlDebugger.debug(`Stream extraction of ${prio} failed: ${err instanceof Error ? err.message : err}`);
    }

    try {
        return await second();
    } catch (secondError) {
        const message = (err: unknown) => err instanceof Error ? err.message : String(err);
        throw new AggregateError([firstError, secondError],
            `Both download methods failed (${prio}: ${message(firstError)} | ${prio === "SABR" ? "adaptive" : "SABR"}: ${message(secondError)})`);
    }
}
