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
import { APP_BADGE_METRICS, type AppBadgeMetric } from '../contract.ts'
import { recordAppBadgeStatus, type AppBadgeStatus } from './appBadgeStatus.ts'
import type { TaskbarTally } from './taskbarSummary.ts'

/** The three preferences that decide the badge. */
export interface AppBadgePreferences {
  /** Master switch; off leaves the OS badge untouched. */
  readonly enabled: boolean
  /** Which category the number counts. */
  readonly metric: AppBadgeMetric
  /** Show the "unspecified" dot when the metric is zero but work is running. */
  readonly dotForRunning: boolean
}

/** What to hand the renderer Badging API, or `undefined` to clear. */
export type AppBadgeSpec =
  | { readonly kind: 'count'; readonly count: number }
  | { readonly kind: 'dot' }

/** Coerce an unvalidated Host value into a known metric. */
export function normalizeAppBadgeMetric(value: unknown): AppBadgeMetric {
  return typeof value === 'string' && (APP_BADGE_METRICS as readonly string[]).includes(value)
    ? (value as AppBadgeMetric)
    : 'actionable'
}

/** The raw count behind one metric; `actionable` sums failed, pending and unread. */
export function countForAppBadge(tally: TaskbarTally, metric: AppBadgeMetric): number {
  switch (metric) {
    case 'failed': return tally.failed ?? 0
    case 'pending': return tally.pending
    case 'actionable': return (tally.failed ?? 0) + tally.pending + tally.unread
    case 'running': return tally.running
    case 'unread':
    default: return tally.unread
  }
}

/**
 * Resolve the badge for one tally.
 *
 * `undefined` clears: it means the preference is off, nothing is counted, or —
 * with the dot disabled — the chosen metric is zero even though work runs. The
 * returned count is not clamped: Electron/Chromium saturate the rendered `99+`,
 * so reporting the real number keeps `app.getBadgeCount()` honest.
 */
export function resolveAppBadge(
  tally: TaskbarTally | undefined,
  preferences: AppBadgePreferences,
): AppBadgeSpec | undefined {
  if (!preferences.enabled || tally === undefined) return undefined
  const count = countForAppBadge(tally, preferences.metric)
  if (count > 0) return { kind: 'count', count }
  if (preferences.dotForRunning && tally.running > 0) return { kind: 'dot' }
  return undefined
}

/** The `navigator` surface the controller needs; injectable for tests. */
export interface AppBadgeNavigatorLike {
  setAppBadge?(contents?: number): Promise<void>
  clearAppBadge?(): Promise<void>
}

/** One snapshot of the inputs the controller renders. */
export interface AppBadgeTarget {
  readonly preferences: AppBadgePreferences
  /** Scoped tally, or `undefined` before the first Host snapshot arrives. */
  readonly tally?: TaskbarTally
}

export interface InstallAppBadgeOptions {
  /** Read the current preferences and tally; called on every store change. */
  readonly getTarget: () => AppBadgeTarget
  /** Subscribe to Client-store changes; returns an unsubscribe. */
  readonly subscribe: (listener: () => void) => () => void
  /** Defaults to the page's `navigator`; tests pass a stub. */
  readonly navigator?: AppBadgeNavigatorLike
  /** Defaults to `window.isSecureContext`; tests pass a boolean. */
  readonly secure?: boolean
  /** Page-hide hook used to clear the OS badge on unload. */
  readonly listenPageHide?: (listener: () => void) => () => void
}

function pageNavigator(): AppBadgeNavigatorLike | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator
}

function pageIsSecure(): boolean {
  return typeof window === 'undefined' ? false : window.isSecureContext !== false
}

function defaultPageHideHook(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  window.addEventListener('pagehide', listener)
  return () => window.removeEventListener('pagehide', listener)
}

/**
 * Install the badge controller and return its cleanup.
 *
 * Unsupported or insecure pages install nothing and only record why. The
 * cleanup clears the OS badge: a disabled or reloaded plugin must not leave a
 * count the user can no longer explain. Hidden windows are deliberately *not*
 * cleaned — a Dock/taskbar badge is most useful while the app has no focus.
 */
export function installAppBadge(options: InstallAppBadgeOptions): () => void {
  const navigatorLike = options.navigator ?? pageNavigator()
  if (typeof navigatorLike?.setAppBadge !== 'function' ||
      typeof navigatorLike.clearAppBadge !== 'function') {
    recordAppBadgeStatus('unsupported')
    return () => { /* nothing installed */ }
  }
  if ((options.secure ?? pageIsSecure()) === false) {
    recordAppBadgeStatus('insecure')
    return () => { /* nothing installed */ }
  }

  // What we have set, so cleanup only ever clears our own badge. The API is
  // application-wide, so blindly calling `clearAppBadge()` at startup could
  // wipe a value another surface owns.
  let applied: 'dot' | `count:${number}` | undefined
  let disposed = false

  const clearOwn = (): void => {
    if (applied === undefined) return
    applied = undefined
    try {
      void navigatorLike.clearAppBadge?.().catch(() => { /* silent by contract */ })
    } catch {
      // A sandboxed frame may throw synchronously; the badge just stays.
    }
  }

  const apply = (): void => {
    if (disposed) return
    const target = options.getTarget()
    const spec = resolveAppBadge(target.tally, target.preferences)
    if (spec === undefined) {
      clearOwn()
      recordAppBadgeStatus('idle')
      return
    }
    const key: `dot` | `count:${number}` =
      spec.kind === 'count' ? `count:${spec.count}` : 'dot'
    if (key === applied) return
    applied = key
    try {
      if (spec.kind === 'count') {
        void navigatorLike.setAppBadge?.(spec.count).catch(() => { /* silent */ })
      } else {
        void navigatorLike.setAppBadge?.().catch(() => { /* silent */ })
      }
      recordAppBadgeStatus(key as AppBadgeStatus)
    } catch {
      recordAppBadgeStatus('error')
    }
  }

  const onFocus = (): void => {
    applied = undefined
    apply()
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onFocus)
  }
  const unsubscribe = options.subscribe(apply)
  const unhook = (options.listenPageHide ?? defaultPageHideHook)(() => {
    // The page is going away (reload/close). Clear only our own value so the
    // next page does not inherit a stale count.
    clearOwn()
    recordAppBadgeStatus('idle')
  })
  apply()

  return () => {
    disposed = true
    unsubscribe()
    unhook()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', onFocus)
    }
    clearOwn()
    recordAppBadgeStatus('idle')
  }
}
