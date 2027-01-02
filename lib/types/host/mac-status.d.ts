import { DeviceId, type MultiDeviceSnapshot } from '../contract.ts';
import type { DeviceRegistry, SessionAttentionEvent } from './registry.ts';
/** An SSH-launched Web Host must not put another user's work on the console. */
export declare function hasMacDesktop(): boolean;
/** Only emit the final directory name so private full paths never cross IPC. */
export declare function workspaceLabel(cwd: string | undefined): string;
export type MacStatusItemKind = 'failed' | 'pending' | 'running' | 'unread';
export interface MacStatusSessionItem {
    readonly kind: MacStatusItemKind;
    readonly deviceId: string;
    readonly deviceName: string | null;
    readonly sessionId: string;
    readonly title: string;
    readonly workspace: string;
}
export interface MacStatusDeviceItem {
    readonly id: string;
    readonly name: string | null;
    readonly state: string;
    readonly failed: number;
    readonly pending: number;
    readonly running: number;
    readonly unread: number;
    readonly stale: boolean;
    readonly items: readonly MacStatusSessionItem[];
}
export interface MacStatusNotification {
    readonly kind: 'failed' | 'pending' | 'completed';
    readonly count: number;
    readonly title: string;
    readonly subtitle: string;
    readonly body: string;
    readonly sound: boolean;
}
export interface MacTaskStatusPayload {
    readonly menu: boolean;
    readonly muted: boolean;
    readonly counts: {
        readonly failed: number;
        readonly pending: number;
        readonly running: number;
        readonly unread: number;
    };
    readonly items: readonly MacStatusSessionItem[];
    readonly devices: readonly MacStatusDeviceItem[];
    readonly notifications: readonly MacStatusNotification[];
}
/** Build structured notifications from coalesced events (failed & pending stay distinct). */
export declare function buildMacNotifications(events: readonly SessionAttentionEvent[], zh?: boolean): MacStatusNotification[];
/**
 * Send structured counts, sanitized session titles, workspace basenames, and
 * notifications only. Never forward full paths, raw snapshots, or credentials.
 */
export declare function macTaskStatus(snapshot: MultiDeviceSnapshot, events: readonly SessionAttentionEvent[] | ReadonlySet<string>, zh?: boolean): MacTaskStatusPayload;
export interface MacStatusActions {
    readonly openSession?: (deviceId: DeviceId, sessionId: string) => void;
    readonly openDevice?: (deviceId: DeviceId) => void;
    readonly markAllRead?: () => void;
    readonly toggleMute?: () => void;
    readonly isSessionFocused?: (deviceId: DeviceId, sessionId: string) => boolean;
    readonly shouldSuppressOsNotifications?: () => boolean;
}
/** One native menu per Host, irrespective of how many browser tabs subscribe. */
export declare function installMacStatus(registry: Pick<DeviceRegistry, 'snapshot' | 'onSnapshotChanged'>, script: URL, getOrigin: () => string | undefined, actions?: MacStatusActions): {
    completed(id: string): void;
    notifyEvent(event: SessionAttentionEvent): void;
    dispose(): void;
};
