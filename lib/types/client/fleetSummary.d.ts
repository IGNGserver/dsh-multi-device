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
import type { DeviceAttentionView } from '../attention.ts';
import { type MultiDeviceSnapshot } from '../contract.ts';
/**
 * Aggregate every enabled device's attention view, or `undefined` when the Host
 * does not publish the projection at all.
 *
 * An empty-but-fresh result is still returned: the component then renders
 * nothing, which is what "nothing to report" should look like.
 */
export declare function fleetAttentionView(snapshot: MultiDeviceSnapshot): DeviceAttentionView | undefined;
