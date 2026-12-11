import type Innertube from "youtubei.js";
import type { Types } from "youtubei.js";
import { ytdlDebugger } from "../Debugger";
import { Readable } from "node:stream";
import { Constants, Utils } from "youtubei.js";
import { BotGuardSimplified } from "../BotGuard";

const TEN_MB = 10 * 1024 * 1024;
const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));

/**
 * requirePoToken: the media requests need a PoToken (GVS token, bound to the video ID), added as the `pot` parameter.
 * requireDecipher: the URLs are signed / throttled and go through youtubei.js's player (needs a JS evaluator).
 */
export type ClientList = { client: Types.InnerTubeClient, requirePoToken: boolean, requireDecipher: boolean }[];

// Clients that need no PoToken first (yt-dlp's PO Token Guide: VISIONOS and WEB_EMBEDDED need none, MWEB needs one for
// media requests, and may only get SABR formats). WEB_EMBEDDED is last: youtubei.js 18.3 can get "This video is unavailable"
// (152-18) with it. Not ANDROID_VR: its media requests got 403 as a guest (December 2026).
const RELIABLE_CLIENTS: ClientList = [
    {
        client: "VISIONOS",
        requirePoToken: false,
        requireDecipher: false
    },
    {
        client: "MWEB",
        requirePoToken: true,
        requireDecipher: true
    },
    {
        client: "WEB_EMBEDDED",
        requirePoToken: false,
        requireDecipher: true
    }
] as const;

export async function createAdaptiveStreamMultiStep(innertube: Innertube, videoId: string, clientList?: ClientList) {
    ytdlDebugger.debug("Downloading by trying to clients...");

    let firstRun = true;
    let poToken: string | undefined = undefined;
    const errors: Error[] = [];

    for (const client of clientList ?? RELIABLE_CLIENTS) {
        if (!firstRun) await wait(500);
        firstRun = false;

        ytdlDebugger.debug(`Attempting to download video using ${client.client}...`);
        try {
            if (client.requirePoToken && !poToken) {
                // Media (GVS) tokens are bound to the video ID now, not to the session (BgUtils README, yt-dlp PO Token Guide)
                const botguard = await BotGuardSimplified.create(innertube);
                poToken = await botguard.createBindingToken(videoId);
            }
            const stream = await createAdaptiveStream(innertube, videoId, client.client, client.requirePoToken ? poToken : undefined, client.requireDecipher);
            return stream;
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            ytdlDebugger.debug(`Downloading of video failed with ${client.client}: ${error.message}`);
            errors.push(new Error(`${client.client}: ${error.message}`, { cause: error }));
        }
    }

    // Each client's reason, instead of a bare "failed"
    throw new AggregateError(errors, `Stream extraction failed with every client (${errors.map(error => error.message).join(" | ")})`);
}

export async function createAdaptiveStream(innertube: Innertube, videoId: string, client?: Types.InnerTubeClient, poToken?: string, decipher = false) {
    const info = await innertube.getBasicInfo(videoId, {
        client: client ?? "VISIONOS",
        po_token: poToken as string
    });

    // getBasicInfo doesn't throw for unplayable videos (bot check, age restriction, removed...): stop with YouTube's reason
    const playability = info.playability_status;
    if (playability && playability.status !== "OK") {
        throw new Error(`Not playable (${playability.status}${playability.reason ? `: ${playability.reason}` : ""})`);
    }

    const format = info.chooseFormat({
        type: "audio",
        quality: "best",
        format: "any"
    });

    let url = decipher ? await format.decipher(innertube.session.player) : format.url;

    // youtubei.js only adds `pot` to media URLs from Innertube.create({ po_token }): the token minted for this video
    // is added here (the player request alone doesn't make the media requests valid)
    if (url && poToken) {
        const withToken = new URL(url);
        withToken.searchParams.set("pot", poToken);
        url = withToken.toString();
    }

    if (!format || !url || !format.content_length) {
        throw new Error("Unable to find matching formats.");
    }

    const contentLength = Number(format.content_length);
    ytdlDebugger.debug(`Found format for ${videoId} (${contentLength} total bytes)`);

    const mainAbortController = new AbortController();

    const initialEnd = Math.min(TEN_MB - 1, contentLength - 1);
    const initialUrl = `${url}&cpn=${info.cpn}&range=0-${initialEnd}`;

    ytdlDebugger.debug(`Probing stream with initial range: 0-${initialEnd}`);

    const initialResponse = await innertube.session.http.fetch_function(initialUrl, {
        headers: Constants.STREAM_HEADERS,
        signal: mainAbortController.signal
    });

    if (!initialResponse.ok || !initialResponse.body) {
        throw new Error(`Probe failed. Status: ${initialResponse.status}`);
    }

    ytdlDebugger.debug("Probe successful. Initial 10MB response received. Initializing stream...");

    let initialBody: ReadableStream | null = initialResponse.body;
    let nextByteStart = initialEnd + 1;
    let chunkAbortController: AbortController | null = null;
    let isFetching = false;

    const readable = new Readable({
        highWaterMark: 4 * 1024 * 1024,

        async read() {
            if (isFetching) return;

            if (nextByteStart >= contentLength && !initialBody) {
                ytdlDebugger.debug("All bytes consumed. Ending stream with push(null).");
                this.push(null);
                return;
            }

            isFetching = true;

            try {
                if (initialBody) {
                    const bodyStream = initialBody;
                    initialBody = null;

                    ytdlDebugger.debug("Pushing initial 10MB probe chunks into stream...");
                    for await (const rawChunk of Utils.streamToIterable(bodyStream)) {
                        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                        this.push(chunk);
                    }
                    ytdlDebugger.debug(`Finished pushing initial probe. Next byte target: ${nextByteStart} / ${contentLength}`);
                } else if (nextByteStart < contentLength) {
                    const chunkEnd = Math.min(nextByteStart + TEN_MB - 1, contentLength - 1);
                    const chunkUrl = `${url}&cpn=${info.cpn}&range=${nextByteStart}-${chunkEnd}`;

                    ytdlDebugger.debug(`Fetching chunk range: ${nextByteStart}-${chunkEnd} (Progress: ${Math.round((nextByteStart / contentLength) * 100)}%)`);

                    chunkAbortController = new AbortController();

                    const chunkResponse = await innertube.session.http.fetch_function(chunkUrl, {
                        headers: Constants.STREAM_HEADERS,
                        signal: chunkAbortController.signal
                    });

                    if (!chunkResponse.ok || !chunkResponse.body) {
                        throw new Error(`Chunk fetch failed at byte ${nextByteStart}. Status: ${chunkResponse.status}`);
                    }

                    for await (const rawChunk of Utils.streamToIterable(chunkResponse.body)) {
                        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                        this.push(chunk);
                    }

                    nextByteStart = chunkEnd + 1;
                }
            } catch (err: any) {
                if (err.name !== 'AbortError') {
                    ytdlDebugger.debug(`Stream error: ${err.message}`);
                    this.destroy(err);
                }
            } finally {
                isFetching = false;
                if (nextByteStart < contentLength && this.readableLength < this.readableHighWaterMark) {
                    setImmediate(() => this._read(0));
                } else if (nextByteStart >= contentLength) {
                    this.push(null);
                }
            }
        },

        destroy(err, callback) {
            mainAbortController.abort();
            if (chunkAbortController) {
                try {
                    chunkAbortController.abort();
                } catch {
                    // no-op. cancel error
                }
            }
            callback(err);
        }
    });

    return readable;
}