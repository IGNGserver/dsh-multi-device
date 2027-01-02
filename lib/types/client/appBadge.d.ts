/**
 * OS application badge for the fleet-wide task count.
 *
 * Windows shows the aggregate in the taskbar title, but macOS hides the window
 * title (`hiddenInset`), so the Dock badge is the only place a Mac user can see
 * background progress. Electron exposes the standard renderer Badging API
 * (`navigator.setAppBadge` / `clearAppBadge`) without any preload or
 * main-process change; it reaches `Browser::SetBadgeCount` and becomes:
 *
 * - macOS: the system Dock badge (a red bubble), saturating at `99+`.
 * - Windows: a 16×16 taskbar overlay icon drawn by Electron.
 * - Linux: a `com.canonical.Unity.LauncherEntry` D-Bus signal, visible only on
 *   docks that implement it (KDE Plasma, Ubuntu Dock); native GNOME ignores it.
 * - Browsers: only an installed PWA on macOS/Windows has an OS target; a
 *   regular tab silently resolves.
 *
 * The API carries exactly one integer (or "unspecified" = dot), so this module
 * picks one category, maps `0` to a clear, and never invents richer payloads.
 * Failures are silent by design; {@link ./appBadgeStatus.ts} records what was
 * attempted for Diagnostics.
 *
 * @module dsh-multi-device/client/appBadge
 */
import { type AppBadgeMetric } from '../contract.ts';
import type { TaskbarTally } from './taskbarSummary.ts';
/** The three preferences that decide the badge. */
export interface AppBadgePreferences {
    /** Master switch; off leaves the OS badge untouched. */
    readonly enabled: boolean;
    /** Which category the number counts. */
    readonly metric: AppBadgeMetric;
    /** Show the "unspecified" dot when the metric is zero but work is running. */
    readonly dotForRunning: boolean;
}
/** What to hand the renderer Badging API, or `undefined` to clear. */
export type AppBadgeSpec = {
    readonly kind: 'count';
    readonly count: number;
} | {
    readonly kind: 'dot';
};
/** Coerce an unvalidated Host value into a known metric. */
export declare function normalizeAppBadgeMetric(value: unknown): AppBadgeMetric;
/** The raw count behind one metric; `actionable` sums failed, pending and unread. */
export declare function countForAppBadge(tally: TaskbarTally, metric: AppBadgeMetric): number;
/**
 * Resolve the badge for one tally.
 *
 * `undefined` clears: it means the preference is off, nothing is counted, or —
 * with the dot disabled — the chosen metric is zero even though work runs. The
 * returned count is not clamped: Electron/Chromium saturate the rendered `99+`,
 * so reporting the real number keeps `app.getBadgeCount()` honest.
 */
export declare function resolveAppBadge(tally: TaskbarTally | undefined, preferences: AppBadgePreferences): AppBadgeSpec | undefined;
/** The `navigator` surface the controller needs; injectable for tests. */
export interface AppBadgeNavigatorLike {
    setAppBadge?(contents?: number): Promise<void>;
    clearAppBadge?(): Promise<void>;
}
/** One snapshot of the inputs the controller renders. */
export interface AppBadgeTarget {
    readonly preferences: AppBadgePreferences;
    /** Scoped tally, or `undefined` before the first Host snapshot arrives. */
    readonly tally?: TaskbarTally;
}
export interface InstallAppBadgeOptions {
    /** Read the current preferences and tally; called on every store change. */
    readonly getTarget: () => AppBadgeTarget;
    /** Subscribe to Client-store changes; returns an unsubscribe. */
    readonly subscribe: (listener: () => void) => () => void;
    /** Defaults to the page's `navigator`; tests pass a stub. */
    readonly navigator?: AppBadgeNavigatorLike;
    /** Defaults to `window.isSecureContext`; tests pass a boolean. */
    readonly secure?: boolean;
    /** Page-hide hook used to clear the OS badge on unload. */
    readonly listenPageHide?: (listener: () => void) => () => void;
}
/**
 * Install the badge controller and return its cleanup.
 *
 * Unsupported or insecure pages install nothing and only record why. The
 * cleanup clears the OS badge: a disabled or reloaded plugin must not leave a
 * count the user can no longer explain. Hidden windows are deliberately *not*
 * cleaned — a Dock/taskbar badge is most useful while the app has no focus.
 */
export declare function installAppBadge(options: InstallAppBadgeOptions): () => void;
