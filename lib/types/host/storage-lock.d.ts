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
