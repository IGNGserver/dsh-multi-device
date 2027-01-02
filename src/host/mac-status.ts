import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { DeviceId, LOCAL_DEVICE_ID, type MultiDeviceSnapshot } from '../contract.ts'
import type { DeviceRegistry, SessionAttentionEvent } from './registry.ts'

/** An SSH-launched Web Host must not put another user's work on the console. */
export function hasMacDesktop(): boolean {
  if (process.platform !== 'darwin' || process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.CI) return false
  try {
    return statSync('/dev/console').uid === process.getuid?.()
  } catch { return false }
}

/** Prefer the installed DSH app icon; fall back to the bundled monochrome template. */
function dshIcon(): string {
  for (const base of [import.meta.url, process.argv[1]]) {
    if (!base) continue
    try {
      const resolve = createRequire(base.startsWith('file:') ? base : realpathSync(base)).resolve
      return resolve('@deepseek-ai/dsh-web-frontend/dist/favicon.svg')
    } catch { /* Desktop may bundle the Web assets inside its application. */ }
  }
  try {
    const fallback = fileURLToPath(new URL('../../macos/dsh-template.svg', import.meta.url))
    if (existsSync(fallback)) return fallback
  } catch { /* ignore */ }
  return ''
}

function loopbackOrigin(getOrigin: () => string | undefined): string {
  try {
    const url = new URL(getOrigin() ?? '')
    if (['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      return url.origin
    }
  } catch { /* The listener may still be starting. */ }
  return ''
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(cleaned).slice(0, maxLen).join('')
}

/** Only emit the final directory name so private full paths never cross IPC. */
export function workspaceLabel(cwd: string | undefined): string {
  if (typeof cwd !== 'string' || cwd.trim() === '') return ''
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normalized === '') return ''
  return cleanText(basename(normalized), 28)
}

function isZhLocale(): boolean {
  const lang = process.env.LANG ?? process.env.LC_ALL ?? Intl.DateTimeFormat().resolvedOptions().locale ?? ''
  return lang.toLowerCase().startsWith('zh')
}

export type MacStatusItemKind = 'failed' | 'pending' | 'running' | 'unread'

export interface MacStatusSessionItem {
  readonly kind: MacStatusItemKind
  readonly deviceId: string
  readonly deviceName: string | null
  readonly sessionId: string
  readonly title: string
  readonly workspace: string
}

export interface MacStatusDeviceItem {
  readonly id: string
  readonly name: string | null
  readonly state: string
  readonly failed: number
  readonly pending: number
  readonly running: number
  readonly unread: number
  readonly stale: boolean
  readonly items: readonly MacStatusSessionItem[]
}

export interface MacStatusNotification {
  readonly kind: 'failed' | 'pending' | 'completed'
  readonly count: number
  readonly title: string
  readonly subtitle: string
  readonly body: string
  readonly sound: boolean
}

export interface MacTaskStatusPayload {
  readonly menu: boolean
  readonly muted: boolean
  readonly counts: {
    readonly failed: number
    readonly pending: number
    readonly running: number
    readonly unread: number
  }
  readonly items: readonly MacStatusSessionItem[]
  readonly devices: readonly MacStatusDeviceItem[]
  readonly notifications: readonly MacStatusNotification[]
}

const KIND_ORDER: readonly MacStatusItemKind[] = ['failed', 'pending', 'running', 'unread']
const MAX_MENU_ITEMS = 8
const MAX_DEVICE_ITEMS = 5
const MAX_PENDING_EVENTS = 50
const COALESCE_DELAY_MS = 1_500

function pendingKindLabel(kind: SessionAttentionEvent['pendingKind'], zh: boolean): string {
  switch (kind) {
    case 'approval': return zh ? '等待工具审批' : 'Approval required'
    case 'plan-review': return zh ? '等待计划评审' : 'Plan review required'
    case 'question':
    default: return zh ? '等待你的回复' : 'Reply needed'
  }
}

/** Build structured notifications from coalesced events (failed & pending stay distinct). */
export function buildMacNotifications(
  events: readonly SessionAttentionEvent[],
  zh = isZhLocale(),
): MacStatusNotification[] {
  if (events.length === 0) return []
  const failedEvents = events.filter(e => e.kind === 'failed')
  const pendingEvents = events.filter(e => e.kind === 'pending')
  const completedEvents = events.filter(e => e.kind === 'completed')
  const out: MacStatusNotification[] = []

  const labelFor = (ev: SessionAttentionEvent): string => {
    const title = cleanText(ev.title, 48)
    return title !== '' ? title : cleanText(ev.sessionId.split('~').pop(), 24)
  }
  const subtitleFor = (ev: SessionAttentionEvent): string => {
    const device = ev.deviceId === LOCAL_DEVICE_ID ? (zh ? '本机' : 'This Mac') : cleanText(ev.deviceName, 24)
    const ws = workspaceLabel(ev.workspace)
    return [device, ws].filter(Boolean).join(' · ')
  }

  for (const ev of failedEvents.slice(0, 3)) {
    out.push({
      kind: 'failed',
      count: 1,
      title: zh ? '任务执行失败' : 'Task failed',
      subtitle: subtitleFor(ev),
      body: labelFor(ev),
      sound: true,
    })
  }
  if (failedEvents.length > 3) {
    out.push({
      kind: 'failed',
      count: failedEvents.length - 3,
      title: zh ? `另有 ${failedEvents.length - 3} 个任务执行失败` : `${failedEvents.length - 3} more tasks failed`,
      subtitle: 'DSH',
      body: failedEvents.slice(3, 5).map(labelFor).join(zh ? '、' : ', '),
      sound: false,
    })
  }

  for (const ev of pendingEvents.slice(0, 3)) {
    out.push({
      kind: 'pending',
      count: 1,
      title: pendingKindLabel(ev.pendingKind, zh),
      subtitle: subtitleFor(ev),
      body: labelFor(ev),
      sound: true,
    })
  }
  if (pendingEvents.length > 3) {
    out.push({
      kind: 'pending',
      count: pendingEvents.length - 3,
      title: zh ? `另有 ${pendingEvents.length - 3} 个任务等待回复` : `${pendingEvents.length - 3} more tasks need reply`,
      subtitle: 'DSH',
      body: pendingEvents.slice(3, 5).map(labelFor).join(zh ? '、' : ', '),
      sound: false,
    })
  }

  if (completedEvents.length === 1) {
    const ev = completedEvents[0]!
    out.push({
      kind: 'completed',
      count: 1,
      title: zh ? '任务已完成' : 'Task finished',
      subtitle: subtitleFor(ev),
      body: labelFor(ev),
      sound: false,
    })
  } else if (completedEvents.length > 1) {
    const preview = completedEvents.slice(0, 2).map(labelFor).filter(Boolean).join(zh ? '、' : ', ')
    out.push({
      kind: 'completed',
      count: completedEvents.length,
      title: zh ? `${completedEvents.length} 个任务已完成` : `${completedEvents.length} tasks finished`,
      subtitle: 'DSH',
      body: preview,
      sound: false,
    })
  }

  return out
}

function resolveItemTitle(snapshot: MultiDeviceSnapshot, sessionId: string): string {
  const fromTitles = cleanText(snapshot.sessionTitles?.[sessionId], 52)
  if (fromTitles !== '') return fromTitles
  const tail = sessionId.includes('~') ? sessionId.split('~').pop() ?? sessionId : sessionId
  return cleanText(tail, 28)
}

/**
 * Send structured counts, sanitized session titles, workspace basenames, and
 * notifications only. Never forward full paths, raw snapshots, or credentials.
 */
export function macTaskStatus(
  snapshot: MultiDeviceSnapshot,
  events: readonly SessionAttentionEvent[] | ReadonlySet<string>,
  zh = isZhLocale(),
): MacTaskStatusPayload {
  const menu = snapshot.ui?.macMenuBar !== false
  const muted = snapshot.ui?.macNotificationsMuted === true
  const notifyEnabled = snapshot.ui?.macNotifications !== false && !muted
  const devices: MacStatusDeviceItem[] = []
  const allItems: MacStatusSessionItem[] = []
  let totalFailed = 0
  let totalPending = 0
  let totalRunning = 0
  let totalUnread = 0

  const legacyFinished = events instanceof Set ? events : undefined
  const structuredEvents = Array.isArray(events) ? events as readonly SessionAttentionEvent[] : []
  const eligibleFreshIds = new Set<string>()
  const legacyCompletedEvents: SessionAttentionEvent[] = []

  const deviceEntries = [
    { id: LOCAL_DEVICE_ID, name: '', enabled: true, state: 'connected' },
    ...snapshot.devices,
  ]

  for (const device of deviceEntries) {
    const view = snapshot.attentionByDevice?.[device.id]
    if (!view || device.enabled === false) continue
    const failedIds = view.failedSessionIds ?? []
    const deviceName = device.id === LOCAL_DEVICE_ID ? null : cleanText(device.name, 32)
    if (view.fresh) {
      for (const id of view.eligibleSessionIds) {
        eligibleFreshIds.add(id)
        if (legacyFinished?.has(id) && notifyEnabled) {
          legacyCompletedEvents.push({
            kind: failedIds.includes(id) ? 'failed' : 'completed',
            sessionId: id,
            deviceId: device.id as DeviceId,
            deviceName: deviceName ?? '',
            title: snapshot.sessionTitles?.[id],
            workspace: view.cwdBySession?.[id],
          })
        }
      }
    }

    totalFailed += failedIds.length
    totalPending += view.pendingSessionIds.length
    totalRunning += view.runningSessionIds.length
    totalUnread += view.unreadSessionIds.length

    if (menu) {
      const deviceItems: MacStatusSessionItem[] = []
      const pushGroup = (kind: MacStatusItemKind, ids: readonly string[]): void => {
        for (const id of ids) {
          const item: MacStatusSessionItem = {
            kind,
            deviceId: device.id,
            deviceName,
            sessionId: cleanText(id, 256),
            title: resolveItemTitle(snapshot, id),
            workspace: workspaceLabel(view.cwdBySession?.[id]),
          }
          allItems.push(item)
          if (deviceItems.length < MAX_DEVICE_ITEMS) deviceItems.push(item)
        }
      }
      pushGroup('failed', failedIds)
      pushGroup('pending', view.pendingSessionIds)
      pushGroup('running', view.runningSessionIds)
      pushGroup('unread', view.unreadSessionIds)

      devices.push({
        id: device.id,
        name: deviceName,
        state: device.state ?? 'connected',
        failed: failedIds.length,
        pending: view.pendingSessionIds.length,
        running: view.runningSessionIds.length,
        unread: view.unreadSessionIds.length,
        stale: !view.fresh,
        items: deviceItems,
      })
    }
  }

  let notifications: MacStatusNotification[] = []
  if (notifyEnabled) {
    if (legacyFinished !== undefined) {
      notifications = buildMacNotifications(legacyCompletedEvents, zh)
    } else if (structuredEvents.length > 0) {
      const allowed = structuredEvents.filter(ev => eligibleFreshIds.has(ev.sessionId))
      notifications = buildMacNotifications(allowed, zh)
    }
  }

  const sortedItems = menu
    ? [...allItems]
        .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))
        .slice(0, MAX_MENU_ITEMS)
    : []

  return {
    menu,
    muted,
    counts: {
      failed: totalFailed,
      pending: totalPending,
      running: totalRunning,
      unread: totalUnread,
    },
    items: sortedItems,
    devices: menu ? devices : [],
    notifications,
  }
}

type Helper = ChildProcessByStdio<Writable, Readable | null, null>

export interface MacStatusActions {
  readonly openSession?: (deviceId: DeviceId, sessionId: string) => void
  readonly openDevice?: (deviceId: DeviceId) => void
  readonly markAllRead?: () => void
  readonly toggleMute?: () => void
  readonly isSessionFocused?: (deviceId: DeviceId, sessionId: string) => boolean
  readonly shouldSuppressOsNotifications?: () => boolean
}

/** One native menu per Host, irrespective of how many browser tabs subscribe. */
export function installMacStatus(
  registry: Pick<DeviceRegistry, 'snapshot' | 'onSnapshotChanged'>,
  script: URL,
  getOrigin: () => string | undefined,
  actions: MacStatusActions = {},
) {
  let helper: Helper | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let retryAfter = 0
  let last = ''
  let stdoutPending = ''
  const pendingEvents: SessionAttentionEvent[] = []
  const legacyFinished = new Set<string>()
  const icon = dshIcon()

  const handleHelperLine = (line: string): void => {
    try {
      const parsed = JSON.parse(line) as { action?: unknown; deviceId?: unknown; sessionId?: unknown }
      if (!parsed || typeof parsed.action !== 'string') return
      switch (parsed.action) {
        case 'openSession':
          if (typeof parsed.deviceId === 'string' && typeof parsed.sessionId === 'string' && parsed.sessionId !== '') {
            actions.openSession?.(DeviceId(parsed.deviceId), parsed.sessionId)
          }
          break
        case 'openDevice':
          if (typeof parsed.deviceId === 'string' && parsed.deviceId !== '') {
            actions.openDevice?.(DeviceId(parsed.deviceId))
          }
          break
        case 'markAllRead':
          actions.markAllRead?.()
          break
        case 'toggleMute':
          actions.toggleMute?.()
          break
        default:
          break
      }
    } catch {
      // Ignore malformed stdout lines from helper.
    }
  }

  const stop = (): void => {
    const child = helper
    helper = undefined
    last = ''
    stdoutPending = ''
    if (!child) return
    child.stdin.end()
    // A menu being tracked can defer AppKit's delivery of EOF.
    const deadline = setTimeout(() => child.kill(), 1_500)
    deadline.unref()
    child.once('close', () => clearTimeout(deadline))
  }

  const start = (): Helper => {
    const child = spawn('/usr/bin/osascript', ['-l', 'AppleScript', fileURLToPath(script), icon], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' },
    })
    const failed = (closed = false): void => {
      if (helper !== child) return
      if (closed) {
        helper = undefined
        last = ''
        stdoutPending = ''
      } else stop()
      retryAfter = Date.now() + 30_000
      schedule(30_000)
      console.warn('[dsh-multi-device] macOS status helper unavailable')
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (helper !== child) return
      stdoutPending += chunk
      const lines = stdoutPending.split('\n')
      stdoutPending = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (line !== '') handleHelperLine(line)
      }
    })
    child.once('error', () => failed())
    child.stdin.on('error', () => failed())
    child.once('close', () => failed(true))
    child.stdin.on('drain', () => { if (helper === child) schedule(150) })
    return child
  }

  const enqueueEvent = (event: SessionAttentionEvent): void => {
    if (stopped) return
    if (actions.isSessionFocused?.(event.deviceId, event.sessionId)) return
    if (actions.shouldSuppressOsNotifications?.()) return
    const key = `${event.kind}:${event.sessionId}`
    if (!pendingEvents.some(existing => `${existing.kind}:${existing.sessionId}` === key)) {
      if (pendingEvents.length >= MAX_PENDING_EVENTS) pendingEvents.shift()
      pendingEvents.push(event)
    }
    // Coalesce bursts briefly while keeping failed/pending alerts responsive.
    schedule(event.kind === 'completed' ? COALESCE_DELAY_MS : 250)
  }

  const update = (): void => {
    timer = undefined
    if (stopped) return
    try {
      // AppKit may stop reading while tracking a menu. Queue one fresh
      // snapshot on drain, never a backlog of obsolete counts.
      if (helper?.stdin.writableNeedDrain) return
      if (Date.now() < retryAfter) {
        schedule(retryAfter - Date.now())
        return
      }
      const snapshot = registry.snapshot()
      const useEvents = pendingEvents.length > 0
      const eventsBatch = useEvents ? [...pendingEvents] : undefined
      const legacyBatch = !useEvents && legacyFinished.size > 0 ? new Set(legacyFinished) : undefined
      const state = macTaskStatus(snapshot, eventsBatch ?? legacyBatch ?? [])
      if (!state.menu && state.notifications.length === 0) {
        pendingEvents.length = 0
        legacyFinished.clear()
        stop()
        return
      }
      const line = JSON.stringify({ ...state, origin: state.menu ? loopbackOrigin(getOrigin) : '' })
      if (line === last && state.notifications.length === 0) return
      helper ??= start()
      // ASCII framing keeps multibyte names intact across partial pipe reads.
      const encoded = line.replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n'
      const written = helper.stdin.write(encoded)
      // Only clear buffered notifications after write() succeeded so crashes or
      // synchronous pipe failures never silently swallow alerts.
      if (eventsBatch !== undefined) pendingEvents.splice(0, eventsBatch.length)
      if (legacyBatch !== undefined) {
        for (const id of legacyBatch) legacyFinished.delete(id)
      }
      last = line
      if (!state.menu) stop()
      else if (written === false) {
        // Backpressure active; drain listener will schedule the next snapshot.
      }
    } catch {
      stop()
      console.warn('[dsh-multi-device] Could not update macOS task status')
    }
  }

  const schedule = (delayMs = 150): void => {
    if (stopped) return
    if (timer !== undefined) return
    timer = setTimeout(update, Math.max(150, delayMs, retryAfter - Date.now()))
    timer.unref()
  }

  const off = registry.onSnapshotChanged(() => schedule(150))
  schedule(150)

  return {
    completed(id: string) {
      if (stopped) return
      if (actions.isSessionFocused?.(LOCAL_DEVICE_ID, id)) return
      if (actions.shouldSuppressOsNotifications?.()) return
      legacyFinished.add(id)
      schedule(150)
    },
    notifyEvent(event: SessionAttentionEvent) {
      enqueueEvent(event)
    },
    dispose() {
      stopped = true
      off()
      clearTimeout(timer)
      pendingEvents.length = 0
      legacyFinished.clear()
      stop()
    },
  }
}
