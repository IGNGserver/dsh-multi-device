/**
 * Fleet attention join for the tab strip's summary capsule.
 *
 * The capsule reuses {@link AttentionDetails}, so the important contract is the
 * synthetic view: enabled devices only, category members deduplicated, freshness
 * ANDed, and no invented data when the Host predates the projection.
 */
import { describe, expect, it } from 'vitest'
import type { DeviceAttentionView } from '../src/attention.ts'
import { fleetAttentionView } from '../src/client/fleetSummary.ts'
import { attentionSegments } from '../src/client/AttentionDetails.tsx'
import { DeviceId, type DeviceView, type MultiDeviceSnapshot } from '../src/contract.ts'

function device(over: Partial<DeviceView> & { id: string }): DeviceView {
  return {
    id: DeviceId(over.id), name: over.id, enabled: true, state: 'connected',
    transportKind: 'ssh', targetSummary: 'ssh://fixture', keepNativeAlive: true,
    protocolVersion: '0.2', realtime: true, reconnectAttempt: 0,
    sessionCount: 0, runningSessionCount: 0, pendingApprovalCount: 0, workspaceCount: 0,
    ...over,
  } as DeviceView
}

function view(over: Partial<DeviceAttentionView>): DeviceAttentionView {
  return {
    eligibleSessionIds: [], runningSessionIds: [], pendingSessionIds: [], unreadSessionIds: [],
    pendingRequestCount: 0, fresh: true, ...over,
  }
}

function snapshot(over: Partial<MultiDeviceSnapshot>): MultiDeviceSnapshot {
  return {
    revision: 1,
    devices: [],
    sshConfigHosts: [],
    unreadSessionIds: [],
    ...over,
  }
}

describe('fleet attention view', () => {
  it('stays undefined when the Host publishes no projection', () => {
    expect(fleetAttentionView(snapshot({}))).toBeUndefined()
  })

  it('joins every enabled device, local included, and drops disabled ones', () => {
    const fleet = fleetAttentionView(snapshot({
      devices: [device({ id: 'dev-a' }), device({ id: 'dev-b', enabled: false })],
      attentionByDevice: {
        local: view({ runningSessionIds: ['local-run'], unreadSessionIds: ['local-unread'] }),
        'dev-a': view({
          runningSessionIds: ['md~dev-a~r'],
          pendingSessionIds: ['md~dev-a~p'],
          pendingRequestCount: 2,
        }),
        'dev-b': view({ unreadSessionIds: ['md~dev-b~u'], pendingSessionIds: ['md~dev-b~p'] }),
      },
    }))
    expect(fleet).toBeDefined()
    expect(fleet!.runningSessionIds).toEqual(['local-run', 'md~dev-a~r'])
    expect(fleet!.pendingSessionIds).toEqual(['md~dev-a~p'])
    expect(fleet!.unreadSessionIds).toEqual(['local-unread'])
    expect(fleet!.pendingRequestCount).toBe(2)
    expect(fleet!.fresh).toBe(true)
    // The capsule renders in urgency order and omits the empty category.
    expect(attentionSegments(fleet).map(segment => segment.category))
      .toEqual(['pending', 'running', 'unread'])
  })

  it('deduplicates members and merges running attribution', () => {
    const fleet = fleetAttentionView(snapshot({
      devices: [device({ id: 'dev-a' })],
      attentionByDevice: {
        local: view({
          runningSessionIds: ['shared'],
          runningDetails: { shared: { self: true, subagentCount: 0 } },
        }),
        'dev-a': view({
          runningSessionIds: ['shared', 'md~dev-a~r'],
          runningDetails: { 'md~dev-a~r': { self: false, subagentCount: 2 } },
        }),
      },
    }))
    expect(fleet!.runningSessionIds).toEqual(['shared', 'md~dev-a~r'])
    expect(fleet!.runningDetails).toEqual({
      shared: { self: true, subagentCount: 0 },
      'md~dev-a~r': { self: false, subagentCount: 2 },
    })
  })

  it('is stale when any included device is stale', () => {
    const fleet = fleetAttentionView(snapshot({
      devices: [device({ id: 'dev-a' })],
      attentionByDevice: {
        local: view({ unreadSessionIds: ['local'] }),
        'dev-a': view({ runningSessionIds: ['md~dev-a~r'], fresh: false }),
      },
    }))
    expect(fleet!.fresh).toBe(false)
  })

  it('returns a quiet but fresh view for an all-clear fleet', () => {
    const fleet = fleetAttentionView(snapshot({
      devices: [device({ id: 'dev-a' })],
      attentionByDevice: {
        local: view({}),
        'dev-a': view({}),
      },
    }))
    expect(fleet).toBeDefined()
    expect(attentionSegments(fleet)).toEqual([])
  })

  it('ignores projection rows for devices the snapshot no longer lists', () => {
    const fleet = fleetAttentionView(snapshot({
      devices: [],
      attentionByDevice: {
        local: view({ unreadSessionIds: ['local'] }),
        'removed-device': view({ pendingSessionIds: ['md~removed-device~p'] }),
      },
    }))
    expect(fleet!.pendingSessionIds).toEqual([])
    expect(fleet!.unreadSessionIds).toEqual(['local'])
  })
})
