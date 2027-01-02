/** Pure, shared attention projection. No runtime or Node dependencies. */
export interface SessionAttentionFact {
  readonly sessionId: string
  readonly deviceId: string
  readonly running: boolean
  readonly blank?: boolean
  readonly origin?: string
  readonly archived?: boolean
  readonly pendingInteractionKind?: string
  readonly pendingRequestCount?: number
  readonly runningSubagentCount?: number
  /** Whether the latest completed turn ended with an execution error (DSH 0.3+). */
  readonly failed?: boolean
  /** Optional display title extracted when the local catalog exposes it. */
  readonly title?: string
  /** Workspace directory when the catalog exposes it; used by workspace-scoped totals. */
  readonly cwd?: string
}

/** Why one Session is counted as running: its own run, its children, or both. */
export interface RunningDetail {
  readonly self: boolean
  readonly subagentCount: number
}

export interface DeviceAttentionView {
  readonly eligibleSessionIds: string[]
  readonly failedSessionIds?: string[]
  readonly runningSessionIds: string[]
  readonly pendingSessionIds: string[]
  readonly unreadSessionIds: string[]
  readonly pendingRequestCount: number
  /** False means retained/partial data, not an authoritative zero. */
  readonly fresh: boolean
  /**
   * Per-running-Session attribution, present only when at least one Session is
   * running. The menu and Diagnostics use it to explain a blue count that has
   * no visible running row of its own.
   */
  readonly runningDetails?: Readonly<Record<string, RunningDetail>>
  /**
   * `cwd` for the Sessions in the four visible categories. Used only to
   * restrict a workspace-scoped title; limited to members so a large catalog
   * never turns into a path dump.
   */
  readonly cwdBySession?: Readonly<Record<string, string>>
}

export interface AttentionPolicy {
  readonly currentSessionId?: string
  readonly fresh?: boolean
}

export function emptyDeviceAttention(fresh = true): DeviceAttentionView {
  return {
    eligibleSessionIds: [], failedSessionIds: [], runningSessionIds: [], pendingSessionIds: [],
    unreadSessionIds: [], pendingRequestCount: 0, fresh,
  }
}

function count(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

/**
 * Merge duplicate catalog facts before classifying. Never truncate to a visible
 * sidebar page. `parentSessionId` deliberately plays no role: forks are roots
 * for attention purposes; subagents and side conversations have no independent sidebar row.
 * Failed (unread execution error) > pending > running (including running children) > unread, exclusively.
 */
export function selectDeviceAttention(
  facts: readonly SessionAttentionFact[],
  unread: ReadonlySet<string>,
  policy: AttentionPolicy = {},
): Record<string, DeviceAttentionView> {
  const devices = new Map<string, Map<string, {
    hidden: boolean; blank: boolean; running: boolean; failed: boolean
    runningSelf: boolean; runningChildren: number; pending: number; cwd?: string
  }>>()
  for (const fact of facts) {
    let sessions = devices.get(fact.deviceId)
    if (sessions === undefined) devices.set(fact.deviceId, sessions = new Map())
    const previous = sessions.get(fact.sessionId)
    const pending = Math.max(count(fact.pendingRequestCount), fact.pendingInteractionKind ? 1 : 0)
    const runningSelf = previous?.runningSelf === true || fact.running
    const runningChildren = Math.max(previous?.runningChildren ?? 0, count(fact.runningSubagentCount))
    sessions.set(fact.sessionId, {
      hidden: previous?.hidden === true || fact.archived === true || fact.origin === 'subagent' || fact.origin === 'side',
      blank: (previous?.blank ?? true) && fact.blank === true,
      running: runningSelf || runningChildren > 0,
      failed: previous?.failed === true || fact.failed === true,
      runningSelf,
      runningChildren,
      pending: Math.max(previous?.pending ?? 0, pending),
      ...(previous?.cwd !== undefined
        ? { cwd: previous.cwd }
        : fact.cwd !== undefined && fact.cwd !== '' ? { cwd: fact.cwd } : {}),
    })
  }
  return Object.fromEntries([...devices.keys()].sort().map(deviceId => {
    const eligibleSessionIds: string[] = []
    const failedSessionIds: string[] = []
    const runningSessionIds: string[] = []
    const pendingSessionIds: string[] = []
    const unreadSessionIds: string[] = []
    const runningDetails: Record<string, RunningDetail> = {}
    const cwdBySession: Record<string, string> = {}
    let pendingRequestCount = 0
    for (const [sessionId, fact] of [...devices.get(deviceId)!].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      if (fact.hidden || (fact.blank && sessionId !== policy.currentSessionId)) continue
      eligibleSessionIds.push(sessionId)
      if (fact.pending > 0) {
        pendingSessionIds.push(sessionId)
        pendingRequestCount += fact.pending
        if (fact.cwd !== undefined) cwdBySession[sessionId] = fact.cwd
      } else if (fact.running) {
        runningSessionIds.push(sessionId)
        runningDetails[sessionId] = { self: fact.runningSelf, subagentCount: fact.runningChildren }
        if (fact.cwd !== undefined) cwdBySession[sessionId] = fact.cwd
      } else if (unread.has(sessionId) && fact.failed) {
        failedSessionIds.push(sessionId)
        if (fact.cwd !== undefined) cwdBySession[sessionId] = fact.cwd
      } else if (unread.has(sessionId)) {
        unreadSessionIds.push(sessionId)
        if (fact.cwd !== undefined) cwdBySession[sessionId] = fact.cwd
      }
    }
    return [deviceId, {
      eligibleSessionIds, failedSessionIds, runningSessionIds, pendingSessionIds, unreadSessionIds,
      pendingRequestCount, fresh: policy.fresh !== false,
      ...(runningSessionIds.length === 0 ? {} : { runningDetails }),
      ...(Object.keys(cwdBySession).length === 0 ? {} : { cwdBySession }),
    }]
  }))
}

/** All UI unread surfaces consume this exact union when the Host supplies it. */
export function attentionUnreadIds(byDevice: Readonly<Record<string, DeviceAttentionView>>): Set<string> {
  return new Set(Object.values(byDevice).flatMap(view => view.unreadSessionIds))
}

/** Failed (execution error, unread) Session IDs across every device view. */
export function attentionFailedIds(byDevice: Readonly<Record<string, DeviceAttentionView>>): Set<string> {
  return new Set(Object.values(byDevice).flatMap(view => view.failedSessionIds ?? []))
}

/** Actionable Session IDs (failed + pending + unread) across every device view. */
export function attentionActionableIds(byDevice: Readonly<Record<string, DeviceAttentionView>>): Set<string> {
  return new Set(Object.values(byDevice).flatMap(view => [
    ...(view.failedSessionIds ?? []),
    ...view.pendingSessionIds,
    ...view.unreadSessionIds,
  ]))
}
