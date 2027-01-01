import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyDeviceAttention, selectDeviceAttention } from '../src/attention.ts'
import type { MultiDeviceSnapshot } from '../src/contract.ts'
import { installMacStatus, macTaskStatus } from '../src/host/mac-status.ts'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn }))
afterEach(() => {
  vi.useRealTimers()
  spawn.mockReset()
})

function snapshot() {
  const attentionByDevice = selectDeviceAttention([
    { deviceId: 'local', sessionId: 'done', running: false, cwd: '/private/work' },
    { deviceId: 'local', sessionId: 'side', origin: 'side', running: true },
    { deviceId: 'local', sessionId: 'fork', origin: 'rewind', running: true },
    { deviceId: 'local', sessionId: 'child', origin: 'subagent', running: false },
    { deviceId: 'local', sessionId: 'old', archived: true, running: false },
    { deviceId: 'other', sessionId: 'wait', running: true, pendingRequestCount: 1 },
  ], new Set(['done', 'old', 'child']))
  attentionByDevice.disabled = { ...emptyDeviceAttention(), eligibleSessionIds: ['disabled'] }
  attentionByDevice.offline = { ...emptyDeviceAttention(false), eligibleSessionIds: ['cached'], unreadSessionIds: ['cached'] }
  return {
    attentionByDevice,
    sessionTitles: { done: 'sensitive title' },
    devices: [
      { id: 'other', name: '开发\n机', enabled: true },
      { id: 'disabled', name: 'unused', enabled: false },
      { id: 'offline', name: 'Offline', enabled: true },
    ],
  } as unknown as MultiDeviceSnapshot
}

describe('macOS task status', () => {
  it('only notifies about observed, eligible completions and labels cached device counts', () => {
    const finished = new Set(['done', 'side', 'child', 'old', 'disabled', 'cached'])
    const state = macTaskStatus(snapshot(), finished)
    expect(state).toEqual({ menu: true, completed: 1, devices: [
      { name: null, running: 1, pending: 0, unread: 1, stale: false },
      { name: '开发 机', running: 0, pending: 1, unread: 0, stale: false },
      { name: 'Offline', running: 0, pending: 0, unread: 1, stale: true },
    ] })
    expect(macTaskStatus(snapshot(), new Set()).completed).toBe(0)
    expect(macTaskStatus({ ...snapshot(), ui: { macNotifications: false } }, finished).completed).toBe(0)
    expect(macTaskStatus({ ...snapshot(), ui: { macMenuBar: false } }, finished)).toEqual({
      menu: false, completed: 1, devices: [],
    })
  })

  it('buffers completion ids while the pipe is full and limits retries after a helper crash', () => {
    vi.useFakeTimers()
    const stdin = Object.assign(new EventEmitter(), { writableNeedDrain: false, write: vi.fn(), end: vi.fn() })
    const child = Object.assign(new EventEmitter(), { stdin, kill: vi.fn() })
    spawn.mockReturnValue(child)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = installMacStatus({ snapshot, onSnapshotChanged: () => () => {} },
      new URL('../macos/status.applescript', import.meta.url), () => 'https://remote.invalid')
    try {
      vi.advanceTimersByTime(200)
      expect(JSON.parse(stdin.write.mock.calls[0]![0]).origin).toBe('')
      stdin.writableNeedDrain = true
      host.completed('done')
      vi.advanceTimersByTime(200)
      expect(stdin.write).toHaveBeenCalledTimes(1)
      stdin.writableNeedDrain = false
      stdin.emit('drain')
      vi.advanceTimersByTime(200)
      expect(JSON.parse(stdin.write.mock.calls[1]![0]).completed).toBe(1)
      child.emit('close', 1)
      vi.advanceTimersByTime(5_000)
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(25_000)
      expect(spawn).toHaveBeenCalledTimes(2)
      expect(JSON.parse(stdin.write.mock.calls[2]![0]).completed).toBe(0)
    } finally {
      host.dispose()
      child.emit('close')
      warn.mockRestore()
    }
  })

  it('coalesces revisions, reuses the process and closes the pipe when disposed', () => {
    vi.useFakeTimers()
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn(() => true), end: vi.fn() })
    const child = Object.assign(new EventEmitter(), { stdin, kill: vi.fn() })
    spawn.mockReturnValue(child)
    const off = vi.fn()
    let update = (): void => {}
    const host = installMacStatus({
      snapshot, onSnapshotChanged: listener => { update = listener; return off },
    }, new URL('../macos/status.applescript', import.meta.url), () => 'http://localhost:3080/?token=private')
    update()
    vi.advanceTimersByTime(200)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn.mock.calls[0]?.[0]).toBe('/usr/bin/osascript')
    expect(spawn.mock.calls[0]?.[1]?.slice(0, 2)).toEqual(['-l', 'AppleScript'])
    expect(String(spawn.mock.calls[0]?.[1]?.[2])).toMatch(/macos[\\/]status\.applescript$/)
    expect(JSON.parse(stdin.write.mock.calls[0]![0])).toMatchObject({ completed: 0, origin: 'http://localhost:3080' })
    update()
    vi.advanceTimersByTime(200)
    expect(stdin.write).toHaveBeenCalledTimes(1)
    host.completed('done')
    host.completed('done')
    vi.advanceTimersByTime(200)
    expect(JSON.parse(stdin.write.mock.calls[1]![0]).completed).toBe(1)
    expect(JSON.stringify(stdin.write.mock.calls)).not.toMatch(/sensitive|private|token/)
    expect(spawn).toHaveBeenCalledTimes(1)
    host.dispose()
    expect(off).toHaveBeenCalledTimes(1)
    expect(stdin.end).toHaveBeenCalledTimes(1)
    child.emit('close')
    vi.runAllTimers()
    expect(child.kill).not.toHaveBeenCalled()
  })
})
