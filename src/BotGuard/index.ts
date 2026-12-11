import type { Innertube } from "youtubei.js"
import crypto from "node:crypto";
import path from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { BotguardOperations, GenerateToken, Refresh, Shutdown, WorkerResponse } from "./types";
import { ytdlDebugger } from "../Debugger";

const isCJS = typeof require !== "undefined";

// A BotGuard session is created on the first request (fetches youtube.com + runs the challenge): generous, but not forever
const REQUEST_TIMEOUT_MS = 90_000;
// Used when neither the host nor the Innertube session has a usable time zone (see botguardTimeZone)
const FALLBACK_TIME_ZONE = "America/New_York";

let bgSimplified: BotGuardSimplified | undefined = undefined;

/** The UTC offset of a time zone right now, in minutes (undefined zone: the host's; null: unknown zone). */
function utcOffset(timeZone?: string) {
    if (!timeZone) return -new Date().getTimezoneOffset();
    try {
        const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
            .formatToParts(new Date()).find(part => part.type === "timeZoneName")?.value ?? "";
        const match = name.match(/GMT([+-])(\d{2}):(\d{2})/);
        return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0;
    } catch {
        return null;
    }
}

/**
 * The time zone BotGuard runs in. YouTube flags attestations made with a UTC+0 time zone (UTC, GMT, London in winter...):
 * the PoTokens are then accepted for ~1 minute and SABR fails with "Stream protection attestation rejected", while any
 * other zone works (measured from a Canadian IP: Tokyo, Berlin, Vancouver OK; UTC, GMT, London, Reykjavik rejected).
 * Servers and containers usually run in UTC, so the attestation process gets a real, non-UTC+0 zone of its own:
 * the session's (Innertube.create({ timezone })) if it has one, otherwise FALLBACK_TIME_ZONE. The host's zone is
 * left alone, and used as is when it's fine.
 */
function botguardTimeZone(innertube: Innertube): string | undefined {
    if (utcOffset() !== 0) return undefined;
    const sessionZone = innertube.session.context.client.timeZone;
    const offset = utcOffset(sessionZone);
    if (sessionZone && offset !== null && offset !== 0) return sessionZone;
    return FALLBACK_TIME_ZONE;
}

type Pending = { resolve: (value: any) => void, reject: (error: unknown) => void, timer: NodeJS.Timeout };

export class BotGuardSimplified {
    _activeScriptId: string | undefined;
    private pending = new Map<string, Pending>();

    constructor(
        public _innertube: Innertube,
        /** The attestation process (a child process, so it can run in its own time zone) */
        public worker: ChildProcess
    ) {
        worker.on("message", (message: WorkerResponse<unknown> | { debug: string }) => {
            if ("debug" in message) {
                ytdlDebugger.debug(`(BotGuard worker) ${message.debug.replace("[YouTubeDL]: ", "")}`);
                return;
            }
            const request = this.pending.get(message.exec);
            if (!request) return;
            this.settle(message.exec);
            if ("d" in message) request.resolve(message.d);
            else request.reject(message.e);
        });

        // Never throw from these handlers: that would crash the host application
        worker.on("error", (error) => ytdlDebugger.debug(`BotGuard worker error: ${error.message}`));
        worker.on("exit", (code, signal) => {
            if (bgSimplified === this) bgSimplified = undefined; // The next create() starts a new one
            if (this.pending.size) ytdlDebugger.debug(`BotGuard worker exited (code ${code}, signal ${signal}) with ${this.pending.size} pending request(s)`);
            for (const [execId, request] of this.pending) {
                this.settle(execId);
                request.reject(new Error(`The BotGuard worker exited (code ${code}, signal ${signal})`));
            }
        });

        this.updateRef();
    }

    static async create(innertube: Innertube, force = false) {
        if (bgSimplified && !force) return bgSimplified;
        if (bgSimplified) await bgSimplified.kill().catch(() => null);

        const workerPath = path.join(
            __dirname,
            "BotGuard",
            `worker.${isCJS ? "c" : "m"}js`
        );

        const timeZone = botguardTimeZone(innertube);
        if (timeZone) ytdlDebugger.debug(`The host runs in a UTC+0 time zone, which YouTube flags: BotGuard runs in ${timeZone}`);

        const worker = fork(workerPath, [], {
            // "advanced": Uint8Array tokens and Error objects survive the IPC channel
            serialization: "advanced",
            env: timeZone ? { ...process.env, SIMPLE_YTDL_BOTGUARD_TZ: timeZone } : process.env,
            stdio: ["ignore", "inherit", "inherit", "ipc"],
        });

        const botguardSimplified = new BotGuardSimplified(innertube, worker);
        bgSimplified = botguardSimplified;

        return botguardSimplified;
    }

    /** The worker only keeps the host alive while a request is pending (like the unref'd Worker thread it replaced). */
    private updateRef() {
        const channel = this.worker.channel as { ref?: () => void, unref?: () => void } | null | undefined;
        if (this.pending.size) {
            this.worker.ref();
            channel?.ref?.();
        } else {
            this.worker.unref();
            channel?.unref?.();
        }
    }

    private settle(execId: string) {
        const request = this.pending.get(execId);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(execId);
        this.updateRef();
    }

    private generateExecId() {
        return `${Date.now()}${crypto.randomBytes(16).toString("hex")}`;
    }

    private request<T>(message: GenerateToken | Shutdown | Refresh): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            if (!this.worker.connected) {
                if (bgSimplified === this) bgSimplified = undefined;
                return reject(new Error("The BotGuard worker is not running"));
            }
            const timer = setTimeout(() => {
                this.settle(message.exec);
                reject(new Error(`The BotGuard worker did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`));
            }, REQUEST_TIMEOUT_MS);
            this.pending.set(message.exec, { resolve, reject, timer });
            this.updateRef();
            this.worker.send(message, (error) => {
                if (!error) return;
                this.settle(message.exec);
                reject(error);
            });
        });
    }

    private tokenRequest<T>(op: GenerateToken["op"], binder: string) {
        return this.request<T>({
            d: { binder },
            exec: this.generateExecId(),
            op,
            ua: this._innertube.session.user_agent,
        });
    }

    createBindingToken(videoId: string) {
        return this.tokenRequest<string>(BotguardOperations.BindingToken, videoId);
    }

    generatePlaceholder(bindingId: string) {
        return this.tokenRequest<string>(BotguardOperations.PlaceholderToken, bindingId);
    }

    createUnsafeBindingToken(videoId: string) {
        return this.tokenRequest<Uint8Array<ArrayBufferLike>>(BotguardOperations.UnsafeBindingToken, videoId);
    }

    /** Creates a new BotGuard session (new challenge and integrity token): after YouTube rejected the current one's tokens. */
    async refreshSession() {
        await this.request<{}>({ d: {}, exec: this.generateExecId(), op: BotguardOperations.Refresh, ua: this._innertube.session.user_agent });
    }

    async shutdown() {
        await this.request<{}>({ d: {}, exec: this.generateExecId(), op: BotguardOperations.ShutDown, ua: this._innertube.session.user_agent });
    }

    async kill() {
        if (bgSimplified === this) bgSimplified = undefined;
        await this.shutdown().catch(() => null);
        this.worker.kill();
    }
}
