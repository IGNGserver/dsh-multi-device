import { type MultiDeviceSnapshot } from '../contract.ts';
import type { DeviceRegistry } from './registry.ts';
/** An SSH-launched Web Host must not put another user's work on the console. */
export declare function hasMacDesktop(): boolean;
/** Send counts and device display names only. Never forward a snapshot to osascript. */
export declare function macTaskStatus(snapshot: MultiDeviceSnapshot, finished: ReadonlySet<string>): {
    menu: boolean;
    devices: {
        name: string | null;
        running: number;
        pending: number;
        unread: number;
        stale: boolean;
    }[];
    completed: number;
};
/** One native menu per Host, irrespective of how many browser tabs subscribe. */
export declare function installMacStatus(registry: Pick<DeviceRegistry, 'snapshot' | 'onSnapshotChanged'>, script: URL, getOrigin: () => string | undefined): {
    completed(id: string): void;
    dispose(): void;
};
