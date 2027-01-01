import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { LOCAL_DEVICE_ID, type MultiDeviceSnapshot } from '../contract.ts'
import type { DeviceRegistry } from './registry.ts'

/** An SSH-launched Web Host must not put another user's work on the console. */
export function hasMacDesktop(): boolean {
  if (process.platform !== 'darwin' || process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.CI) return false
  try {
    return statSync('/dev/console').uid === process.getuid?.()
  } catch { return false }
}

/** Use the installed DSH application's own monochrome Web icon. */
function dshIcon(): string {
  for (const base of [import.meta.url, process.argv[1]]) {
    if (!base) continue
    try {
      const resolve = createRequire(base.startsWith('file:') ? base : realpathSync(base)).resolve
      return resolve('@deepseek-ai/dsh-web-frontend/dist/favicon.svg')
    } catch { /* Desktop may bundle the Web assets inside its application. */ }
  }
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

/** Send counts and device display names only. Never forward a snapshot to osascript. */
export function macTaskStatus(snapshot: MultiDeviceSnapshot, finished: ReadonlySet<string>) {
  const devices = []
  let completed = 0
  for (const device of [{ id: LOCAL_DEVICE_ID, name: '', enabled: true }, ...snapshot.devices]) {
    const view = snapshot.attentionByDevice?.[device.id]
    if (!view || device.enabled === false) continue
    if (view.fresh && finished.size && snapshot.ui?.macNotifications !== false) {
      for (const id of view.eligibleSessionIds) if (finished.has(id)) completed++
    }
    devices.push({
      name: device.id === LOCAL_DEVICE_ID ? null : Array.from(device.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).slice(0, 32).join(''),
      running: view.runningSessionIds.length,
      pending: view.pendingSessionIds.length,
      unread: view.unreadSessionIds.length,
      stale: !view.fresh,
    })
  }
  const menu = snapshot.ui?.macMenuBar !== false
  return { menu, devices: menu ? devices : [], completed }
}

type Helper = ChildProcessByStdio<Writable, null, null>

/** One native menu per Host, irrespective of how many browser tabs subscribe. */
export function installMacStatus(
  registry: Pick<DeviceRegistry, 'snapshot' | 'onSnapshotChanged'>,
  script: URL,
  getOrigin: () => string | undefined,
) {
  let helper: Helper | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let retryAfter = 0
  let last = ''
  const finished = new Set<string>()
  const icon = dshIcon()
  const stop = (): void => {
    const child = helper
    helper = undefined
    last = ''
    if (!child) return
    child.stdin.end()
    // A menu being tracked can defer AppKit's delivery of EOF.
    const deadline = setTimeout(() => child.kill(), 1_500)
    deadline.unref()
    child.once('close', () => clearTimeout(deadline))
  }
  const start = (): Helper => {
    const child = spawn('/usr/bin/osascript', ['-l', 'AppleScript', fileURLToPath(script), icon], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' },
    })
    const failed = (closed = false): void => {
      if (helper !== child) return
      if (closed) {
        helper = undefined
        last = ''
      } else stop()
      retryAfter = Date.now() + 30_000
      schedule()
      console.warn('[dsh-multi-device] macOS status helper unavailable')
    }
    child.once('error', () => failed())
    child.stdin.on('error', () => failed())
    child.once('close', () => failed(true))
    child.stdin.on('drain', () => { if (helper === child) schedule() })
    return child
  }
  const update = (): void => {
    timer = undefined
    if (stopped) return
    try {
      // AppKit may stop reading while tracking a menu. Queue one fresh
      // snapshot on drain, never a backlog of obsolete counts.
      if (helper?.stdin.writableNeedDrain) return
      if (Date.now() < retryAfter) {
        schedule()
        return
      }
      const state = macTaskStatus(registry.snapshot(), finished)
      finished.clear()
      if (!state.menu && !state.completed) {
        stop()
        return
      }
      const line = JSON.stringify({ ...state, origin: state.menu ? loopbackOrigin(getOrigin) : '' })
      if (line === last && !state.completed) return
      helper ??= start()
      // ASCII framing keeps multibyte names intact across partial pipe reads.
      helper.stdin.write(line.replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n')
      last = line
      if (!state.menu) stop()
    } catch {
      stop()
      console.warn('[dsh-multi-device] Could not update macOS task status')
    }
  }
  const schedule = (): void => {
    if (stopped || timer) return
    timer = setTimeout(update, Math.max(150, retryAfter - Date.now()))
    timer.unref()
  }
  const off = registry.onSnapshotChanged(schedule)
  schedule()
  return {
    completed(id: string) {
      if (stopped) return
      finished.add(id)
      schedule()
    },
    dispose() {
      stopped = true
      off()
      clearTimeout(timer)
      finished.clear()
      stop()
    },
  }
}
