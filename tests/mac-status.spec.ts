import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyDeviceAttention, selectDeviceAttention } from '../src/attention.ts'
import { DeviceId, type MultiDeviceSnapshot } from '../src/contract.ts'
import { buildMacNotifications, installMacStatus, macTaskStatus, workspaceLabel } from '../src/host/mac-status.ts'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn }))
afterEach(() => {
  vi.useRealTimers()
  spawn.mockReset()
})

function snapshot() {
  const attentionByDevice = selectDeviceAttention([
    { deviceId: 'local', sessionId: 'done', running: false, cwd: '/private/work' },
    { deviceId: 'local', sessionId: 'boom', running: false, failed: true, cwd: '/private/repo' },
    { deviceId: 'local', sessionId: 'side', origin: 'side', running: true },
    { deviceId: 'local', sessionId: 'fork', origin: 'rewind', running: true },
    { deviceId: 'local', sessionId: 'child', origin: 'subagent', running: false },
    { deviceId: 'local', sessionId: 'old', archived: true, running: false },
    { deviceId: 'other', sessionId: 'wait', running: true, pendingRequestCount: 1 },
  ], new Set(['done', 'boom', 'old', 'child']))
  attentionByDevice.disabled = { ...emptyDeviceAttention(), eligibleSessionIds: ['disabled'] }
  attentionByDevice.offline = { ...emptyDeviceAttention(false), eligibleSessionIds: ['cached'], unreadSessionIds: ['cached'] }
  return {
    attentionByDevice,
    sessionTitles: { done: 'Build release', boom: 'Fix login\nbug', wait: 'Approve command' },
    devices: [
      { id: 'other', name: '开发\n机', enabled: true, state: 'connected' },
      { id: 'disabled', name: 'unused', enabled: false, state: 'disabled' },
      { id: 'offline', name: 'Offline', enabled: true, state: 'error' },
    ],
  } as unknown as MultiDeviceSnapshot
}

describe('macOS task status', () => {
  it('only emits basename workspaces, sanitizes titles/names, and tracks failed state', () => {
    expect(workspaceLabel('/private/work')).toBe('work')
    expect(workspaceLabel('C:\\Users\\demo\\proj\\')).toBe('proj')
    const finished = new Set(['done', 'boom', 'side', 'child', 'old', 'disabled', 'cached'])
    const state = macTaskStatus(snapshot(), finished, true)
    expect(state.menu).toBe(true)
    expect(state.counts).toEqual({ failed: 1, pending: 1, running: 1, unread: 2 })
    expect(state.items[0]).toMatchObject({ kind: 'failed', sessionId: 'boom', title: 'Fix login bug', workspace: 'repo' })
    expect(state.items[1]).toMatchObject({ kind: 'pending', sessionId: 'wait', deviceName: '开发 机', title: 'Approve command' })
    expect(state.devices.map(d => ({ name: d.name, failed: d.failed, pending: d.pending, running: d.running, unread: d.unread, stale: d.stale }))).toEqual([
      { name: null, failed: 1, pending: 0, running: 1, unread: 1, stale: false },
      { name: '开发 机', failed: 0, pending: 1, running: 0, unread: 0, stale: false },
      { name: 'Offline', failed: 0, pending: 0, running: 0, unread: 1, stale: true },
    ])
    // Full private paths must never cross the helper pipe.
    expect(JSON.stringify(state)).not.toContain('/private/')
    expect(state.notifications.map(n => n.kind)).toEqual(['failed', 'completed'])
    expect(macTaskStatus(snapshot(), new Set()).notifications).toEqual([])
    expect(macTaskStatus({ ...snapshot(), ui: { macNotifications: false } } as MultiDeviceSnapshot, finished).notifications).toEqual([])
    expect(macTaskStatus({ ...snapshot(), ui: { macNotificationsMuted: true } } as MultiDeviceSnapshot, finished).notifications).toEqual([])
    expect(macTaskStatus({ ...snapshot(), ui: { macMenuBar: false } } as MultiDeviceSnapshot, finished).devices).toEqual([])
  })

  it('builds distinct failed/pending notifications and coalesces multiple completions', () => {
    const notes = buildMacNotifications([
      { kind: 'failed', sessionId: 's1', deviceId: DeviceId('local'), deviceName: '', title: 'Deploy', workspace: '/tmp/app' },
      { kind: 'pending', sessionId: 's2', deviceId: DeviceId('dev1'), deviceName: 'ubuntu', pendingKind: 'approval', title: 'Run rm' },
      { kind: 'completed', sessionId: 's3', deviceId: DeviceId('local'), deviceName: '', title: 'Task A' },
      { kind: 'completed', sessionId: 's4', deviceId: DeviceId('local'), deviceName: '', title: 'Task B' },
    ], true)
    expect(notes).toEqual([
      { kind: 'failed', count: 1, title: '任务执行失败', subtitle: '本机 · app', body: 'Deploy', sound: true },
      { kind: 'pending', count: 1, title: '等待工具审批', subtitle: 'ubuntu', body: 'Run rm', sound: true },
      { kind: 'completed', count: 2, title: '2 个任务已完成', subtitle: 'DSH', body: 'Task A、Task B', sound: false },
    ])
  })

  it('buffers notifications across backpressure, preserves them on write failure, and routes stdout actions', () => {
    vi.useFakeTimers()
    const stdin = Object.assign(new EventEmitter(), { writableNeedDrain: false, write: vi.fn(() => true), end: vi.fn() })
    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })
    const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: vi.fn() })
    spawn.mockReturnValue(child)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const openSession = vi.fn()
    const markAllRead = vi.fn()
    const toggleMute = vi.fn()
    const host = installMacStatus(
      { snapshot, onSnapshotChanged: () => () => {} },
      new URL('../macos/status.applescript', import.meta.url),
      () => 'https://remote.invalid',
      { openSession, markAllRead, toggleMute },
    )
    try {
      vi.advanceTimersByTime(200)
      expect(JSON.parse(stdin.write.mock.calls[0]![0]).origin).toBe('')
      stdin.writableNeedDrain = true
      host.notifyEvent({ kind: 'failed', sessionId: 'boom', deviceId: DeviceId('local'), deviceName: '', title: 'Crash' })
      vi.advanceTimersByTime(400)
      expect(stdin.write).toHaveBeenCalledTimes(1)
      stdin.writableNeedDrain = false
      stdin.emit('drain')
      vi.advanceTimersByTime(200)
      expect(JSON.parse(stdin.write.mock.calls[1]![0]).notifications[0].kind).toBe('failed')

      // Simulate stdout IPC commands coming back from menu clicks.
      stdout.emit('data', JSON.stringify({ action: 'openSession', deviceId: 'local', sessionId: 'boom' }) + '\n')
      stdout.emit('data', JSON.stringify({ action: 'markAllRead' }) + '\n')
      stdout.emit('data', JSON.stringify({ action: 'toggleMute' }) + '\n')
      expect(openSession).toHaveBeenCalledWith(DeviceId('local'), 'boom')
      expect(markAllRead).toHaveBeenCalledOnce()
      expect(toggleMute).toHaveBeenCalledOnce()

      // Simulate synchronous write failure: notification must stay queued until recovery.
      stdin.write.mockImplementationOnce(() => { throw new Error('EPIPE') })
      host.notifyEvent({ kind: 'failed', sessionId: 'boom', deviceId: DeviceId('local'), deviceName: '', title: 'Retry me' })
      vi.advanceTimersByTime(400)
      expect(warn).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(30_000)
      const lastCall = stdin.write.mock.calls.at(-1)![0]
      expect(JSON.parse(lastCall).notifications[0].body).toBe('Retry me')
    } finally {
      host.dispose()
      child.emit('close')
      warn.mockRestore()
    }
  })

  it('coalesces revisions, strips URL tokens, reuses the helper and closes pipe on dispose', () => {
    vi.useFakeTimers()
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true), end: vi.fn() })
    const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })
    const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: vi.fn() })
    spawn.mockReturnValue(child)
    const off = vi.fn()
    let update = (): void => {}
    const host = installMacStatus({
      snapshot, onSnapshotChanged: listener => { update = listener; return off },
    }, new URL('../macos/status.applescript', import.meta.url), () => 'http://localhost:3080/?token=secret')
    update()
    vi.advanceTimersByTime(200)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn.mock.calls[0]?.[0]).toBe('/usr/bin/osascript')
    expect(spawn.mock.calls[0]?.[1]?.slice(0, 2)).toEqual(['-l', 'AppleScript'])
    expect(String(spawn.mock.calls[0]?.[1]?.[2])).toMatch(/macos[\\/]status\.applescript$/)
    expect(JSON.parse(stdin.write.mock.calls[0]![0])).toMatchObject({ origin: 'http://localhost:3080', notifications: [] })
    update()
    vi.advanceTimersByTime(200)
    expect(stdin.write).toHaveBeenCalledTimes(1)
    host.completed('done')
    host.completed('done')
    vi.advanceTimersByTime(200)
    expect(JSON.parse(stdin.write.mock.calls[1]![0]).notifications).toHaveLength(1)
    expect(JSON.stringify(stdin.write.mock.calls)).not.toMatch(/\/private\/|token=secret|secret/)
    expect(spawn).toHaveBeenCalledTimes(1)
    host.dispose()
    expect(off).toHaveBeenCalledTimes(1)
    expect(stdin.end).toHaveBeenCalledTimes(1)
    child.emit('close')
    vi.runAllTimers()
    expect(child.kill).not.toHaveBeenCalled()
  })
})
