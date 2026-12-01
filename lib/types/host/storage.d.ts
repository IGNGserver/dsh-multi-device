export declare function atomicWrite(path: string, text: string): void;
export declare function atomicWriteAsync(path: string, text: string): Promise<void>;
export declare class JsonSnapshotFile {
    readonly path: string;
    private readonly validate?;
    private expected;
    private unreadable;
    private pendingWrites;
    constructor(path: string, validate?: ((value: Record<string, unknown>) => boolean) | undefined);
    private parse;
    read<T>(): T | undefined;
    /** Reject predictable stale/busy writes before callers mutate live services. */
    assertWritable(): void;
    write(value: unknown): void;
    /** Async reads wait for earlier writes on this instance before refreshing CAS state. */
    readAsync<T>(): Promise<T | undefined>;
    private readAsyncNow;
    assertWritableAsync(): Promise<void>;
    /** Serialize asynchronous writes per file; the CAS comparison remains inside the lease. */
    writeAsync(value: unknown): Promise<void>;
    private writeAsyncNow;
}
/** Launcher facts a Host may expose as the Cordis `profileContext` service. */
export interface ProfileDirectoryHint {
    readonly name?: string;
    readonly dir?: string;
}
/**
 * Read the optional `profileContext` service into a plain hint.
 *
 * DSH provides it for profile launches (Desktop/Web); older or standalone
 * hosts may not, so callers fall back to `DSH_PROFILE_DIR` and the legacy
 * `standalone` default instead of failing.
 */
export declare function profileHintFromService(value: unknown): ProfileDirectoryHint | undefined;
/**
 * Resolve the Profile storage with launcher facts first: the `profileContext`
 * service describes the Profile this Host actually loaded, while the
 * `DSH_PROFILE*` variables are only injected into shell-tool executions and are
 * therefore usually absent from the Host process. When neither exists, keep the
 * historical `standalone` fallback so standalone/headless hosts keep their data.
 */
export declare function resolveProfileStorage(home: string, profileContext: ProfileDirectoryHint | undefined, environment?: {
    readonly profileDir?: string;
    readonly profile?: string;
}): {
    dataFile: string;
    secretsFile: string;
};
/** Each Profile owns its state. Legacy shared data is copied, never moved. */
export declare function resolvePluginStorage(home: string, profileDir?: string, profile?: string): {
    dataFile: string;
    secretsFile: string;
};
