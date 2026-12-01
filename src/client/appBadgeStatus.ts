/**
 * Last OS app-badge state this page asked for, for Diagnostics only.
 *
 * The badge APIs give no observable result — a Linux desktop without a
 * LauncherEntry listener resolves the same promise as a macOS Dock update — so
 * the only way to explain "why is there no badge" is to report what the plugin
 * tried. Kept in its own module so both the badge controller and Diagnostics
 * can import it without one depending on the other.
 *
 * @module dsh-multi-device/client/appBadgeStatus
 */

/** What the last badge apply asked the OS for, or why it could not ask. */
export type AppBadgeStatus =
  | 'unsupported'
  | 'insecure'
  | 'idle'
  | 'dot'
  | `count:${number}`
  | 'error'

let current: AppBadgeStatus | undefined

/** Record the state of the most recent apply; Diagnostics reads it back. */
export function recordAppBadgeStatus(status: AppBadgeStatus): void {
  current = status
}

/** The most recent status, or `undefined` before the controller ran. */
export function readAppBadgeStatus(): AppBadgeStatus | undefined {
  return current
}

/** Forget the status; used by tests and by a disposed controller. */
export function resetAppBadgeStatus(): void {
  current = undefined
}
