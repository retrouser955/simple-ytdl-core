import { BotGuardClient } from "bgutils-js/botguard";
import { USER_AGENT, parseLooseJSON, buildURL, getHeaders } from "bgutils-js/utils";
import { WebPoMinter, createColdStartToken } from "bgutils-js/webpo";
import { WebPoSignalOutput } from "bgutils-js/shared-types";
import { JSDOM } from "jsdom";
import type { IRawResponse } from "youtubei.js"
import { ytdlDebugger } from "../Debugger";
import { patchCanvasSupport } from "./patchCanvas";
import { parentPort } from "node:worker_threads";
import { BotguardOperations, GenerateToken, Shutdown, WorkerResponse } from "./types";

let bgSimplified: BotGuardSimplifiedWorker | undefined = undefined;
let bgSimplifiedPromise: Promise<BotGuardSimplifiedWorker> | undefined = undefined;
const requestKey = 'O43z0dpjhgX20SCx4KAo';

// The worker has its own ytdlDebugger: send its messages to the main thread's
ytdlDebugger.onDebug((text) => parentPort?.postMessage({ debug: text }));

const SESSION_REFRESH_MARGIN_MS = 10 * 60 * 1000;

parentPort?.on("message", async (value: GenerateToken | Shutdown) => {
    try {
        if (value.op === BotguardOperations.ShutDown) {
            bgSimplified?.shutdown();
            parentPort?.postMessage({
                exec: value.exec,
                d: {}
            } as WorkerResponse<{}>);
            return;
        }

        const botguard = await BotGuardSimplifiedWorker.create();

        if (value.op === BotguardOperations.BindingToken) {
            const token = await botguard.createBindingToken(value.d.binder);
            const response: WorkerResponse<string> = {
                d: token,
                exec: value.exec
            }

            parentPort?.postMessage(response);
        } else if (value.op === BotguardOperations.PlaceholderToken) {
            const token = botguard.generatePlaceholder(value.d.binder);
            const response: WorkerResponse<string> = {
                d: token,
                exec: value.exec
            }

            parentPort?.postMessage(response);
        } else if (value.op === BotguardOperations.UnsafeBindingToken) {
            const token = await botguard.createUnsafeBindingToken(value.d.binder);
            const response: WorkerResponse<Uint8Array<ArrayBufferLike>> = {
                d: token,
                exec: value.exec
            }

            const buffer = token.buffer;

            if (buffer instanceof ArrayBuffer) {
                parentPort?.postMessage(response, [buffer])
            } else {
                parentPort?.postMessage(response);
            }
        }
    } catch (error) {
        if (error instanceof Error) {
            parentPort?.postMessage({
                e: error,
                exec: value.exec
            } as WorkerResponse<void>);
        } else {
            parentPort?.postMessage({
                e: "An unknown error occured",
                exec: value.exec
            } as WorkerResponse<void>);
        }
    }
})

class BotGuardSimplifiedWorker {
    _activeScriptId: string | undefined;

    constructor(
        public _botguard: BotGuardClient,
        public minter: WebPoMinter,
        private window: JSDOM['window'],
        public expiresAt: number
    ) { }

    get isExpiring() {
        return Date.now() >= this.expiresAt - SESSION_REFRESH_MARGIN_MS;
    }

    static async create(agent?: string, force = false): Promise<BotGuardSimplifiedWorker> {
        if (bgSimplified && !force && !bgSimplified.isExpiring) return bgSimplified;
        // Messages that arrive while the session is being created share it
        if (bgSimplifiedPromise && !force) return bgSimplifiedPromise;
        if (bgSimplified) {
            ytdlDebugger.debug(force ? "Recreating the BotGuard session" : "The BotGuard integrity token expires soon, creating a new session");
            bgSimplified.shutdown();
        }

        bgSimplifiedPromise = BotGuardSimplifiedWorker.createSession(agent);
        try {
            bgSimplified = await bgSimplifiedPromise;
            return bgSimplified;
        } finally {
            bgSimplifiedPromise = undefined;
        }
    }

    private static async createSession(agent?: string): Promise<BotGuardSimplifiedWorker> {
        const dom = new JSDOM('<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>', {
            url: 'https://www.youtube.com',
            referrer: 'https://www.youtube.com/',
            resources: { userAgent: agent ?? USER_AGENT },
        });

        const pageResponse = await fetch('https://www.youtube.com', {
            headers: {
                "accept": "*/*",
                "accept-language": "en-US,en;q=0.7",
                "user-agent": USER_AGENT,
            }
        });

        const pageHtml = await pageResponse.text();

        const ytConfig = pageHtml.match(/ytcfg\.set\(({.+?})\);/s)?.[1];
        if (!ytConfig) {
            throw new Error('Could not find ytcfg in page HTML');
        }

        dom.window.yt = { config_: JSON.parse(ytConfig) /* Needed because of EVENT_ID */ };

        Object.assign(globalThis, {
            yt: dom.window.yt,
            window: dom.window,
            document: dom.window.document,
            location: dom.window.location,
            origin: dom.window.origin
        });

        // Node 21+ has its own navigator (userAgent "Node.js/22", no plugins...), so "if not defined" never replaced it.
        // BotGuard then attests a Node environment: most sessions mint tokens YouTube rejects (SABR stops after ~1 MB / a minute).
        Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

        patchCanvasSupport()

        ytdlDebugger.debug("Loading challenge data")
        const initialAttestationData = pageHtml.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/);

        if (!initialAttestationData || !initialAttestationData[1]) throw new Error("Failed to find the challenge in page HTML");

        const initialAttestationDataJson = parseLooseJSON(initialAttestationData[1]);
        const challengeResponse = initialAttestationDataJson.R as IRawResponse;

        if (!challengeResponse.bgChallenge) throw new Error("Could not find BotGuard challenge")

        const interpreterUrl = challengeResponse.bgChallenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        const bgScriptResponse = await fetch(`https:${interpreterUrl}`);
        const interpreterJavascript = await bgScriptResponse.text();

        ytdlDebugger.debug("Challenge data loaded. Executing challenges");

        if (interpreterJavascript) {
            new Function(interpreterJavascript)();
        } else throw new Error('Loading VM failed.');

        const botGuardClient = await BotGuardClient.create({
            program: challengeResponse.bgChallenge.program,
            globalName: challengeResponse.bgChallenge.globalName,
            globalObject: globalThis
        });

        const webPoSignalOutput: WebPoSignalOutput = [];
        const botguardResponse = await botGuardClient.snapshot({ webPoSignalOutput });

        const payload = [requestKey, botguardResponse];

        const integrityTokenResponse = await fetch(buildURL('GenerateIT', true), {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify(payload)
        });

        const integrityTokenJson = await integrityTokenResponse.json() as [string, number, number, string];

        const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = integrityTokenJson;

        const integrityTokenData = {
            integrityToken,
            estimatedTtlSecs,
            mintRefreshThreshold,
            websafeFallbackToken
        };

        const webPoMinter = await WebPoMinter.create(integrityTokenData, webPoSignalOutput);

        const ttlMs = (estimatedTtlSecs > 0 ? estimatedTtlSecs : 12 * 60 * 60) * 1000;
        ytdlDebugger.debug(`BotGuard session ready (integrity token valid for ${Math.round(ttlMs / 60000)} minutes)`);

        return new BotGuardSimplifiedWorker(botGuardClient, webPoMinter, globalThis['window'] as unknown as JSDOM['window'], Date.now() + ttlMs);
    }

    createBindingToken(videoId: string) {
        return this.minter.mintAsWebsafeString(videoId);
    }

    generatePlaceholder(bindingId: string) {
        return createColdStartToken(bindingId)
    }

    createUnsafeBindingToken(videoId: string) {
        return this.minter.mint(videoId);
    }

    shutdown() {
        try {
            this._botguard.shutdown();
        } finally {
            // no-op
        }

        if (this._activeScriptId) {
            this.window.document.getElementById(this._activeScriptId)?.remove();
        }

        this._activeScriptId = undefined;
        bgSimplified = undefined;
    }
}