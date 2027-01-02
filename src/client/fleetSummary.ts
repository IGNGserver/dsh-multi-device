/**
 * Fleet-wide attention view for the tab strip's summary capsule.
 *
 * The per-device capsules already show one device each. The OS app badge can
 * only surface a single number, so the three categories at once need a surface
 * inside the window: this module joins the Host's per-device projection into
 * one synthetic {@link DeviceAttentionView} that the existing
 * `AttentionDetails` component can render unchanged — capsule, menu, and
 * "open this conversation" behaviour all come for free.
 *
 * Rules mirror the tab capsules exactly:
 * - Disabled devices are excluded, like their tabs.
 * - Local Sessions are always eligible.
 * - Session IDs are namespaced per device, so deduplicating across devices is
 *   still worthwhile defensively and cannot merge two real rows.
 * - `fresh` is the AND of the included views: one stale device dims the fleet
 *   capsule instead of claiming an authoritative total.
 *
 * Only the Host's projection is read; without one (a Host older than the
 * projection) the summary stays hidden rather than inventing per-category IDs.
 *
 * @module dsh-multi-device/client/fleetSummary
 */
import type { DeviceAttentionView, RunningDetail } from '../attention.ts'
import { LOCAL_DEVICE_ID, type MultiDeviceSnapshot } from '../contract.ts'

/**
 * Aggregate every enabled device's attention view, or `undefined` when the Host
 * does not publish the projection at all.
 *
 * An empty-but-fresh result is still returned: the component then renders
 * nothing, which is what "nothing to report" should look like.
 */
export function fleetAttentionView(snapshot: MultiDeviceSnapshot): DeviceAttentionView | undefined {
  const byDevice = snapshot.attentionByDevice
  if (byDevice === undefined) return undefined

  const enabledDeviceIds = new Set<string>([String(LOCAL_DEVICE_ID)])
  for (const device of snapshot.devices) {
    if (device.enabled !== false) enabledDeviceIds.add(String(device.id))
  }

  const eligible = new Set<string>()
  const failed = new Set<string>()
  const running = new Set<string>()
  const pending = new Set<string>()
  const unread = new Set<string>()
  const runningDetails: Record<string, RunningDetail> = {}
  let pendingRequestCount = 0
  let fresh = true
  let included = false

  for (const [deviceId, view] of Object.entries(byDevice)) {
    if (view === undefined || !enabledDeviceIds.has(deviceId)) continue
    included = true
    if (!view.fresh) fresh = false
    for (const sessionId of view.eligibleSessionIds) eligible.add(sessionId)
    for (const sessionId of view.failedSessionIds ?? []) failed.add(sessionId)
    for (const sessionId of view.pendingSessionIds) pending.add(sessionId)
    for (const sessionId of view.unreadSessionIds) unread.add(sessionId)
    for (const sessionId of view.runningSessionIds) {
      running.add(sessionId)
      const detail = view.runningDetails?.[sessionId]
      if (detail !== undefined) runningDetails[sessionId] = detail
    }
    pendingRequestCount += Math.max(0, Math.floor(view.pendingRequestCount))
  }

  if (!included) return undefined
  return {
    eligibleSessionIds: [...eligible],
    failedSessionIds: [...failed],
    runningSessionIds: [...running],
    pendingSessionIds: [...pending],
    unreadSessionIds: [...unread],
    pendingRequestCount,
    fresh,
    ...(Object.keys(runningDetails).length > 0 ? { runningDetails } : {}),
  }
}
