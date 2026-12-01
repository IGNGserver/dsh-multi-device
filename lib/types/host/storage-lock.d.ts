export interface StorageLockLease {
    readonly owner: string;
    release(): void;
}
export interface AsyncStorageLockLease {
    readonly owner: string;
    release(): Promise<void>;
}
/** Test seam: override the PID start-time probe; pass `null` to restore production. */
export declare function setPidStartedAtProbe(probe: ((pid: number) => number | undefined) | null): void;
/** Read-only lock state for diagnostics; never recovers, creates or deletes. */
export interface StorageLockInspection {
    readonly path: string;
    readonly present: boolean;
    readonly readable: boolean;
    readonly stale: boolean;
    readonly ownerPid?: number;
    readonly hostname?: string;
    readonly createdAt?: number;
    readonly ageMs?: number;
}
/**
 * Describe one lock file without touching it.
 *
 * `stale` uses the same continuation rules as recovery, so a support report says
 * exactly whether the next write would self-heal or fail. A lock that cannot be
 * parsed is reported as present but unreadable, never as stale: it is only
 * cleared after a human confirms that no writer exists.
 */
export declare function inspectStorageLock(path: string): StorageLockInspection;
export interface StorageLockSweepResult {
    readonly path: string;
    readonly action: 'absent' | 'recovered' | 'busy';
    readonly detail?: string;
}
/**
 * Best-effort recovery for Host activation: clear a lock proven dead, but never
 * steal a live, foreign or unreadable one. Callers log the result, they do not
 * fail activation over it.
 */
export declare function sweepStorageLock(path: string): StorageLockSweepResult;
export declare function sweepStorageLockAsync(path: string): Promise<StorageLockSweepResult>;
export declare function acquireStorageLock(path: string): StorageLockLease;
export declare function acquireStorageLockAsync(path: string): Promise<AsyncStorageLockLease>;
export declare function assertStorageLockAvailable(path: string): void;
export declare function assertStorageLockAvailableAsync(path: string): Promise<void>;
