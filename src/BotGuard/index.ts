import type { Innertube } from "youtubei.js"
import crypto from "node:crypto";
import path from "node:path";
import { BotguardOperations, GenerateToken, Shutdown, WorkerResponse } from "./types";
import { Worker } from "node:worker_threads";
import { ytdlDebugger } from "../Debugger";

const isCJS = typeof require !== "undefined";

let bgSimplified: BotGuardSimplified | undefined = undefined;

export class BotGuardSimplified {
    _activeScriptId: string | undefined;

    constructor(
        public _innertube: Innertube,
        public worker: Worker
    ) { }

    static async create(innertube: Innertube, force = false) {
        if (bgSimplified && !force) return bgSimplified;
        if (bgSimplified) bgSimplified.shutdown();

        const workerPath = path.join(
            __dirname,
            "BotGuard",
            `worker.${isCJS ? "c" : "m"}js`
        );

        const worker = new Worker(workerPath);

        worker.on("error", (err) => {
            throw new Error("Worker failed to initialize,", {
                cause: err
            })
        });

        worker.unref();

        const botguardSimplified = new BotGuardSimplified(innertube, worker);
        bgSimplified = botguardSimplified;

        return botguardSimplified;
    }

    private generateExecId() {
        return `${Date.now()}${crypto.randomBytes(16).toString("hex")}`;
    }

    private createWorkerPromise<T>(execId: string) {
        return new Promise<T>((res, rej) => {
            const workerListener = (ev: WorkerResponse<T> | { debug: string }) => {
                // Debug messages of the worker (it has its own ytdlDebugger). Forwarded here, by the first pending request only,
                // rather than with a permanent listener: that would keep the unref'd worker referenced
                if ("debug" in ev) {
                    if (this.worker.listeners("message")[0] === workerListener)
                        ytdlDebugger.debug(`(BotGuard worker) ${ev.debug.replace("[YouTubeDL]: ", "")}`);
                    return;
                }
                if (ev.exec === execId) {
                    if ((ev as any).d) {
                        cleanup();
                        res((ev as any).d as T);
                    } else {
                        cleanup();
                        rej((ev as any).e as Error | string)
                    }
                }
            }

            const cleanup = () => {
                this.worker.removeListener("message", workerListener);
            }

            this.worker.addListener("message", workerListener);
        })
    }

    async createBindingToken(videoId: string) {
        const execId = this.generateExecId();
        const message: GenerateToken = {
            d: {
                binder: videoId
            },
            exec: execId,
            op: BotguardOperations.BindingToken,
            ua: this._innertube.session.user_agent,
        }
        this.worker.postMessage(message)
        const response = await this.createWorkerPromise<string>(execId);

        return response;
    }

    async generatePlaceholder(bindingId: string) {
        const execId = this.generateExecId();
        const message: GenerateToken = {
            d: {
                binder: bindingId
            },
            exec: execId,
            op: BotguardOperations.PlaceholderToken,
            ua: this._innertube.session.user_agent,
        }
        this.worker.postMessage(message)
        const response = await this.createWorkerPromise<string>(execId);

        return response;
    }

    async createUnsafeBindingToken(videoId: string) {
        const execId = this.generateExecId();
        const message: GenerateToken = {
            d: {
                binder: videoId
            },
            exec: execId,
            op: BotguardOperations.UnsafeBindingToken,
            ua: this._innertube.session.user_agent,
        }
        this.worker.postMessage(message)
        const response = await this.createWorkerPromise<Uint8Array<ArrayBufferLike>>(execId);

        return response;
    }

    async shutdown() {
        const execId = this.generateExecId();
        const message: Shutdown = {
            exec: execId,
            d: {},
            op: BotguardOperations.ShutDown,
            ua: this._innertube.session.user_agent,
        }
        this.worker.postMessage(message)
        await this.createWorkerPromise<void>(execId);
    }

    async kill() {
        await this.shutdown();
        bgSimplified = undefined;
        return this.worker.terminate();
    }
}