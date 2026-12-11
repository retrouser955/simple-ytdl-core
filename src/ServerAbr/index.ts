import type Innertube from "youtubei.js";
import { Platform, Types, Constants, IPlayerResponse, YTNodes } from "youtubei.js";
import { PlayabilityStatus, type SabrPlaybackOptions, SabrStream } from "googlevideo/sabr-stream"
import { SabrFormat } from "googlevideo/shared-types";
import { BotGuardSimplified } from "../BotGuard";
import { buildSabrFormat, EnabledTrackTypes } from "googlevideo/utils"
import { ytdlDebugger } from "../Debugger";
import { Readable, ReadableOptions } from "node:stream";
import { mergeStreams } from "../StreamUtils/MergeStream";
import { makePlayerRequest } from "./utils";

interface SabrNodeStreamOptions extends ReadableOptions {
    webStream: ReadableStream<Uint8Array>;
    stopSabr: () => void;
}

function setupSabrCleanUpStream(webStream: ReadableStream<ArrayBufferView<ArrayBufferLike>>, stopSabr: () => unknown) {
    const reader = webStream.getReader();
    const cleanupStream = new ReadableStream<ArrayBufferView<ArrayBufferLike>>({
        async pull(container) {
            try {
                const { done, value } = await reader.read();
                if (done) {
                    container.close();
                    return;
                }

                container.enqueue(value);
            } catch (error) {
                container.error(error);
            }
        },
        cancel() {
            stopSabr();
        }
    });

    return cleanupStream
}

// #region SabrStream to NodeJS stream converter
class ServerAbrStream extends Readable {
    stopSabr: () => void;
    private reader: ReadableStreamDefaultReader<Uint8Array>;
    private isPulling = false;
    private isDestroyedOrClosed = false;

    constructor(options: SabrNodeStreamOptions) {
        super({
            highWaterMark: 64 * 1024,
            ...options,
            objectMode: false
        });
        this.stopSabr = options.stopSabr;
        this.reader = options.webStream.getReader();
    }

    override _read(_size: number): void {
        if (this.isPulling || this.isDestroyedOrClosed) return;
        this.pullChunks();
    }

    private async pullChunks() {
        this.isPulling = true;

        try {
            const { done, value } = await this.reader.read();

            if (done) {
                this.push(null);
                return;
            }

            const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
            const canStillPush = this.push(buffer);

            this.isPulling = false;

            if (canStillPush) {
                this.pullChunks();
            }
        } catch (error) {
            this.isPulling = false;
            this.destroy(error instanceof Error ? error : new Error(String(error)));
        }
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        if (this.isDestroyedOrClosed) {
            callback(error);
            return;
        }

        this.isDestroyedOrClosed = true;

        this.reader.cancel(error ?? 'Stream destroyed').catch(() => { });
        this.reader.releaseLock();

        this.stopSabr();

        callback(error);
    }
}
// #endregion

const DEFAULT_OPTIONS: Omit<SabrPlaybackOptions, "isPostLiveDvr"> = {
    enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
    audioPreferences: {
        container: "mp4"
    },
    videoPreferences: {}
};

// youtubei.js needs a JavaScript evaluator to decipher stream URLs; its default one only throws. Since v18 the script it
// passes already ends with `return process(n, sp, s)`: the documented evaluator just runs it
// (https://ytjs.dev/guide/getting-started.html#providing-a-custom-javascript-interpreter).
// An evaluator installed by the application is kept.
if (Platform.shim.eval.name === "evaluate") {
    Platform.shim.eval = async (data: Types.BuildScriptResult, _env: Record<string, Types.VMPrimative>) => new Function(data.output)();
}

export async function createSabrStream(innertube: Innertube, videoId: string, options: Omit<SabrPlaybackOptions, "isPostLiveDvr"> = DEFAULT_OPTIONS) {
    const botguard = await BotGuardSimplified.create(innertube);

    // SABR (WEB client) uses tokens bound to the video ID (googlevideo's examples, LuanRT/googlevideo#38): a session-bound
    // token isn't needed. Given to the stream from the start, so its first requests aren't sent without one.
    const contentPoToken = await botguard.createBindingToken(videoId);

    const playerResponse = await makePlayerRequest(innertube, videoId) as IPlayerResponse;

    // Unplayable (removed, private, bot check, age restriction...): YouTube's reason, instead of a missing-URL error later
    const playability = playerResponse.playability_status;
    if (playability && playability.status !== "OK") {
        throw new Error(`Not playable (${playability.status}${playability.reason ? `: ${playability.reason}` : ""})`);
    }

    const heartbeatParams = playerResponse.heartbeat_params;

    const serverAbrStreamingUrl = await innertube.session.player?.decipher(
        playerResponse.streaming_data?.server_abr_streaming_url,
    );

    const videoPlaybackUstreamerConfig = playerResponse
        .player_config?.media_common_config
        .media_ustreamer_request_config?.video_playback_ustreamer_config;

    if (!videoPlaybackUstreamerConfig) throw new Error("ustreamerConfig not found");
    if (!serverAbrStreamingUrl) throw new Error("serverAbrStreamingUrl not found");

    const sabrFormats: SabrFormat[] = playerResponse.streaming_data?.adaptive_formats.map(buildSabrFormat).filter(f => f.isOriginal ?? true) || [];

    const serverAbrStream = new SabrStream({
        formats: sabrFormats,
        serverAbrStreamingUrl,
        videoPlaybackUstreamerConfig,
        poToken: contentPoToken,
        clientInfo: {
            clientName: parseInt(Constants.CLIENT_NAME_IDS[innertube.session.context.client.clientName as keyof typeof Constants.CLIENT_NAME_IDS]),
            clientVersion: innertube.session.context.client.clientVersion,
        },
        heartbeatParams: {
            // technically heartbeat params accept possible undefined data as shown in the example of the library
            // i dont know why it is typed like this here
            heartbeatServerData: heartbeatParams?.heartbeat_server_data!,
            heartbeatToken: heartbeatParams?.heartbeat_token!,
            intervalMilliseconds: heartbeatParams?.interval_milliseconds!
        },
        callbacks: {
            // @ts-expect-error copied exactly the example but typescript got angry
            onCheckHeartbeat: async (innertubeRequestBody) => {
                const heartbeatResponse = await innertube.actions.execute('/player/heartbeat', {
                    ...innertubeRequestBody,
                    parse: true
                });

                if (!heartbeatResponse.playability_status || !heartbeatResponse.playability_status_memo) {
                    throw new Error('Invalid heartbeat response: missing playability_status');
                }

                const status = heartbeatResponse.playability_status.status as PlayabilityStatus;
                const pollDelayMs = heartbeatResponse.poll_delay_ms;
                const liveStreamability = heartbeatResponse.playability_status_memo?.getType(YTNodes.LiveStreamability).first();
                const displayEndscreen = !!liveStreamability.display_endscreen;
                const offlineSlate = liveStreamability.offline_slate;
                const broadcastId = liveStreamability.broadcast_id;

                return {
                    status,
                    displayEndscreen,
                    offlineSlatePresent: !!offlineSlate,
                    offlineSlateButtonsPresent: !!offlineSlate?.action_buttons.length,
                    broadcastId,
                    pollDelayMs
                };
            },
            onMintPoToken: async () => {
                const minter = await BotGuardSimplified.create(innertube);
                return minter.createUnsafeBindingToken(videoId);
            },
            onReloadPlayerResponse: async (playbackContext) => {
                const playerResponse = await makePlayerRequest(innertube, videoId, playbackContext);
                const serverAbrStreamingUrl = await innertube.session.player?.decipher(playerResponse.streaming_data?.server_abr_streaming_url);
                const videoPlaybackUstreamerConfig = playerResponse.player_config?.media_common_config.media_ustreamer_request_config?.video_playback_ustreamer_config;

                if (!serverAbrStreamingUrl || !videoPlaybackUstreamerConfig) {
                    throw new Error('Missing serverAbrStreamingUrl or videoPlaybackUstreamerConfig in reloaded player response');
                }

                return {
                    videoPlaybackUstreamerConfig,
                    serverAbrStreamingUrl
                };
            },
        },
        videoId
    });

    // Stream protection: 2 = attestation pending, 3 = rejected. googlevideo re-mints a token for each (onMintPoToken) and
    // fails once the server's retry budget is spent. A rejection means YouTube distrusts the BotGuard session: replace it
    // once (new challenge and integrity token), so the next re-mints come from a fresh attestation instead of the same one.
    let lastProtectionStatus: number | undefined;
    let sessionRefreshed = false;
    serverAbrStream.on("streamProtectionStatusUpdate", (update) => {
        if (update.status !== lastProtectionStatus) {
            ytdlDebugger.debug(`Stream protection status: ${update.status} (max retries: ${update.maxRetries ?? "default"})`);
            lastProtectionStatus = update.status;
        }
        if (update.status === 3 && !sessionRefreshed) {
            sessionRefreshed = true;
            ytdlDebugger.debug("YouTube rejected the PoToken: creating a new BotGuard session");
            BotGuardSimplified.create(innertube)
                .then(minter => minter.refreshSession())
                .catch(err => ytdlDebugger.debug(`Couldn't refresh the BotGuard session: ${err instanceof Error ? err.message : err}`));
        }
    });
    serverAbrStream.on("error", (err) => ytdlDebugger.debug(`SABR stream error: ${err.message}`));

    if (options.enabledTrackTypes === EnabledTrackTypes.AUDIO_ONLY) {
        const streams = serverAbrStream.start({
            ...options,
            isPostLiveDvr: !!playerResponse.video_details?.is_post_live_dvr
        });
        const cleanupStream = setupSabrCleanUpStream(streams.audioStream, () => serverAbrStream.abort());

        return Readable.fromWeb(cleanupStream as Parameters<typeof Readable.fromWeb>[0]);
    }

    if (options.enabledTrackTypes === EnabledTrackTypes.VIDEO_ONLY) {
        const streams = serverAbrStream.start({
            ...options,
            isPostLiveDvr: !!playerResponse.video_details?.is_post_live_dvr
        });
        const cleanupStream = setupSabrCleanUpStream(streams.videoStream, () => serverAbrStream.abort());

        return Readable.fromWeb(cleanupStream as Parameters<typeof Readable.fromWeb>[0]);
    }

    const { audioStream, videoStream } = await serverAbrStream.start({
        ...options,
        isPostLiveDvr: !!playerResponse.video_details?.is_post_live_dvr
    });

    ytdlDebugger.debug("Merging audio and video streams into mp4. This may fail if @mediabunny/server is not installed.");
    ytdlDebugger.debug("To ensure reliablity, please either install @mediabunny/server or ensure only MP4 formats are selected with the options parameter")
    const [audioCleanupStream, videoCleanupStream] = [
        setupSabrCleanUpStream(audioStream, () => serverAbrStream.abort()),
        setupSabrCleanUpStream(videoStream, () => serverAbrStream.abort())
    ]

    const mergedStream = await mergeStreams(videoCleanupStream, audioCleanupStream);

    return Readable.fromWeb(mergedStream as Parameters<typeof Readable.fromWeb>[0])

    // const nodeSabrStream = new ServerAbrStream({
    //     stopSabr: () => {
    //         serverAbrStream.abort()
    //     },
    //     webStream: audioStream
    // })
}