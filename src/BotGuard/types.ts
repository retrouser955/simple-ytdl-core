export enum BotguardOperations {
    BindingToken,
    PlaceholderToken,
    UnsafeBindingToken,
    ShutDown,
    Refresh
}

export interface BaseWorkerMessage {
    ua: string | undefined;
    op: BotguardOperations;
    exec: string;
}

export interface GenerateToken extends BaseWorkerMessage {
    d: {
        binder: string
    },
    op: BotguardOperations.BindingToken | BotguardOperations.PlaceholderToken | BotguardOperations.UnsafeBindingToken
}

export interface Shutdown extends BaseWorkerMessage {
    d: {},
    op: BotguardOperations.ShutDown
}

/** Replaces the BotGuard session (new challenge and integrity token) */
export interface Refresh extends BaseWorkerMessage {
    d: {},
    op: BotguardOperations.Refresh
}

export type WorkerResponse<T> = ({ d: T } | { e: Error | string }) & { exec: string }
