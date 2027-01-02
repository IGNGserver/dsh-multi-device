/**
 * App-badge behaviour: the count mapping, the renderer controller, and the
 * Host-persisted preferences behind the Settings rows.
 *
 * The OS badge API is deliberately narrow — one number or a dot, silent
 * failures — so these tests pin what the plugin *asks for*; they cannot prove a
 * platform renders it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  countForAppBadge,
  installAppBadge,
  normalizeAppBadgeMetric,
  resolveAppBadge,
  type AppBadgeNavigatorLike,
  type AppBadgePreferences,
  type AppBadgeTarget,
} from '../src/client/appBadge.ts'
import { readAppBadgeStatus, resetAppBadgeStatus } from '../src/client/appBadgeStatus.ts'
import type { TaskbarTally } from '../src/client/taskbarSummary.ts'
import { DeviceRegistry } from '../src/host/registry.ts'
import { parseControlPlaneRequest } from '../src/runtime.ts'

const tally = (over: Partial<TaskbarTally>): TaskbarTally => ({
  running: 0, pending: 0, unread: 0, ...over,
})

const prefs = (over: Partial<AppBadgePreferences> = {}): AppBadgePreferences => ({
  enabled: true, metric: 'unread', dotForRunning: true, ...over,
})

interface NavigatorStub extends AppBadgeNavigatorLike {
  setAppBadge: ReturnType<typeof vi.fn>
  clearAppBadge: ReturnType<typeof vi.fn>
}

function navigatorStub(): NavigatorStub {
  return {
    setAppBadge: vi.fn(async (_contents?: number) => {}),
    clearAppBadge: vi.fn(async () => {}),
  }
}

const dirs: string[] = []
const registries: DeviceRegistry[] = []

afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  resetAppBadgeStatus()
})

beforeEach(() => {
  resetAppBadgeStatus()
})

describe('app badge resolution', () => {
  it('normalizes unknown metrics back to actionable', () => {
    expect(normalizeAppBadgeMetric('pending')).toBe('pending')
    expect(normalizeAppBadgeMetric('actionable')).toBe('actionable')
    expect(normalizeAppBadgeMetric('failed')).toBe('failed')
    expect(normalizeAppBadgeMetric('running')).toBe('running')
    expect(normalizeAppBadgeMetric('unread')).toBe('unread')
    expect(normalizeAppBadgeMetric('grid')).toBe('actionable')
    expect(normalizeAppBadgeMetric(undefined)).toBe('actionable')
    expect(normalizeAppBadgeMetric(3)).toBe('actionable')
  })

  it('maps each metric onto the tally category', () => {
    const value = tally({ failed: 2, running: 2, pending: 3, unread: 4 })
    expect(countForAppBadge(value, 'failed')).toBe(2)
    expect(countForAppBadge(value, 'running')).toBe(2)
    expect(countForAppBadge(value, 'pending')).toBe(3)
    expect(countForAppBadge(value, 'unread')).toBe(4)
    // Actionable is what waits on the user: failed, needs-reply, or unopened completion.
    expect(countForAppBadge(value, 'actionable')).toBe(9)
  })

  it('is silent when the preference is off or no snapshot has arrived', () => {
    expect(resolveAppBadge(tally({ unread: 2 }), prefs({ enabled: false }))).toBeUndefined()
    expect(resolveAppBadge(undefined, prefs())).toBeUndefined()
  })

  it('counts the chosen category and never clamps the raw number', () => {
    expect(resolveAppBadge(tally({ unread: 2 }), prefs())).toEqual({ kind: 'count', count: 2 })
    expect(resolveAppBadge(tally({ running: 1, pending: 2 }), prefs({ metric: 'actionable' })))
      .toEqual({ kind: 'count', count: 2 })
    expect(resolveAppBadge(tally({ running: 3 }), prefs({ metric: 'running', dotForRunning: false })))
      .toEqual({ kind: 'count', count: 3 })
    // >99 is saturated by Electron/Chromium when rendered; the controller still
    // asks for the real number so app.getBadgeCount() stays truthful.
    expect(resolveAppBadge(tally({ unread: 150 }), prefs())).toEqual({ kind: 'count', count: 150 })
  })

  it('falls back to the dot while work runs, but only when asked', () => {
    expect(resolveAppBadge(tally({ running: 1 }), prefs())).toEqual({ kind: 'dot' })
    expect(resolveAppBadge(tally({ running: 1 }), prefs({ dotForRunning: false }))).toBeUndefined()
    // The running metric already counts those Sessions; a dot would be redundant.
    expect(resolveAppBadge(tally({ running: 1 }), prefs({ metric: 'running' })))
      .toEqual({ kind: 'count', count: 1 })
    expect(resolveAppBadge(tally({}), prefs())).toBeUndefined()
    // A chosen metric outranks the dot.
    expect(resolveAppBadge(tally({ running: 5, pending: 1 }), prefs({ metric: 'pending' })))
      .toEqual({ kind: 'count', count: 1 })
  })
})

describe('app badge controller', () => {
  interface Harness {
    readonly dispose: () => void
    setTarget(next: AppBadgeTarget): void
    notifyStore(): void
    firePageHide(): void
  }

  function harness(navigatorLike: AppBadgeNavigatorLike | undefined, secure = true): Harness {
    let target: AppBadgeTarget = {
      preferences: prefs(),
      tally: tally({ unread: 2 }),
    }
    let listener: () => void = () => {}
    let pageHide: (() => void) | undefined
    const dispose = installAppBadge({
      getTarget: () => target,
      subscribe: (next) => {
        listener = next
        return () => {}
      },
      ...(navigatorLike === undefined ? {} : { navigator: navigatorLike }),
      secure,
      listenPageHide: (fn) => {
        pageHide = fn
        return () => { pageHide = undefined }
      },
    })
    return {
      dispose,
      setTarget(next) { target = next },
      notifyStore: () => { listener() },
      firePageHide: () => { pageHide?.() },
    }
  }

  it('installs nothing without the Badging API and records why', () => {
    const dispose = installAppBadge({
      getTarget: () => ({ preferences: prefs(), tally: tally({ unread: 1 }) }),
      subscribe: () => () => {},
      navigator: { clearAppBadge: async () => {} },
      secure: true,
    })
    expect(readAppBadgeStatus()).toBe('unsupported')
    expect(() => dispose()).not.toThrow()
  })

  it('installs nothing in an insecure context', () => {
    const navigatorLike = navigatorStub()
    const dispose = installAppBadge({
      getTarget: () => ({ preferences: prefs(), tally: tally({ unread: 1 }) }),
      subscribe: () => () => {},
      navigator: navigatorLike,
      secure: false,
    })
    expect(readAppBadgeStatus()).toBe('insecure')
    expect(navigatorLike.setAppBadge).not.toHaveBeenCalled()
    dispose()
  })

  it('leaves the OS badge alone while the preference is off', () => {
    const navigatorLike = navigatorStub()
    let target: AppBadgeTarget = { preferences: prefs({ enabled: false }), tally: tally({ unread: 3 }) }
    let listener: () => void = () => {}
    const dispose = installAppBadge({
      getTarget: () => target,
      subscribe: (next) => { listener = next; return () => {} },
      navigator: navigatorLike,
      secure: true,
      listenPageHide: () => () => {},
    })
    // Another surface may own the application-wide badge; we must not clear it
    // just because our feature starts disabled.
    expect(navigatorLike.setAppBadge).not.toHaveBeenCalled()
    expect(navigatorLike.clearAppBadge).not.toHaveBeenCalled()
    expect(readAppBadgeStatus()).toBe('idle')

    target = { preferences: prefs(), tally: tally({ unread: 3 }) }
    listener()
    expect(navigatorLike.setAppBadge).toHaveBeenCalledWith(3)

    // Once we own it, disposal clears it.
    dispose()
    expect(navigatorLike.clearAppBadge).toHaveBeenCalledTimes(1)
  })

  it('applies the resolved count once per distinct value', () => {
    const navigatorLike = navigatorStub()
    const harnessed = harness(navigatorLike)
    expect(navigatorLike.setAppBadge).toHaveBeenCalledTimes(1)
    expect(navigatorLike.setAppBadge).toHaveBeenCalledWith(2)
    expect(readAppBadgeStatus()).toBe('count:2')

    // Same inputs: no redundant OS call.
    harnessed.notifyStore()
    expect(navigatorLike.setAppBadge).toHaveBeenCalledTimes(1)

    // A new count is applied.
    harnessed.setTarget({ preferences: prefs(), tally: tally({ unread: 5 }) })
    harnessed.notifyStore()
    expect(navigatorLike.setAppBadge).toHaveBeenLastCalledWith(5)

    harnessed.dispose()
  })

  it('shows the dot with the empty form of the API, and clears with clearAppBadge', () => {
    const navigatorLike = navigatorStub()
    const harnessed = harness(navigatorLike)
    harnessed.setTarget({ preferences: prefs(), tally: tally({ running: 2 }) })
    harnessed.notifyStore()
    expect(navigatorLike.setAppBadge).toHaveBeenLastCalledWith()
    expect(readAppBadgeStatus()).toBe('dot')

    harnessed.setTarget({ preferences: prefs(), tally: tally({}) })
    harnessed.notifyStore()
    expect(navigatorLike.clearAppBadge).toHaveBeenCalledTimes(1)
    expect(readAppBadgeStatus()).toBe('idle')
    // `setAppBadge(0)` is invalid in Blink's conversion; it must never be sent.
    expect(navigatorLike.setAppBadge.mock.calls.every(([value]) => value !== 0)).toBe(true)

    harnessed.dispose()
  })

  it('clears the OS badge on dispose and unsubscribes from the store', () => {
    const navigatorLike = navigatorStub()
    let unsubscribed = 0
    let target: AppBadgeTarget = { preferences: prefs(), tally: tally({ unread: 1 }) }
    const dispose = installAppBadge({
      getTarget: () => target,
      subscribe: () => () => { unsubscribed += 1 },
      navigator: navigatorLike,
      secure: true,
      listenPageHide: () => () => {},
    })
    expect(navigatorLike.setAppBadge).toHaveBeenCalledWith(1)
    target = { preferences: prefs({ enabled: false }), tally: tally({ unread: 1 }) }
    dispose()
    expect(navigatorLike.clearAppBadge).toHaveBeenCalledTimes(1)
    expect(unsubscribed).toBe(1)
    expect(readAppBadgeStatus()).toBe('idle')
  })

  it('clears on page hide so a reload cannot inherit a stale count', () => {
    const navigatorLike = navigatorStub()
    const harnessed = harness(navigatorLike)
    harnessed.firePageHide()
    expect(navigatorLike.clearAppBadge).toHaveBeenCalledTimes(1)
    // The new page starts from "nothing applied" and repaints on the next data.
    harnessed.setTarget({ preferences: prefs(), tally: tally({ unread: 4 }) })
    harnessed.notifyStore()
    expect(navigatorLike.setAppBadge).toHaveBeenLastCalledWith(4)
    harnessed.dispose()
  })

  it('swallows a rejected badge call instead of breaking the client', async () => {
    const navigatorLike = navigatorStub()
    navigatorLike.setAppBadge.mockRejectedValueOnce(new Error('no dock permission'))
    const harnessed = harness(navigatorLike)
    await Promise.resolve()
    harnessed.setTarget({ preferences: prefs(), tally: tally({ unread: 9 }) })
    expect(() => harnessed.notifyStore()).not.toThrow()
    await Promise.resolve()
    expect(navigatorLike.setAppBadge).toHaveBeenLastCalledWith(9)
    harnessed.dispose()
  })
})

describe('Host preference plumbing', () => {
  function registry(dir: string): DeviceRegistry {
    const value = new DeviceRegistry(join(dir, 'data.json'), join(dir, 'secrets.json'), {
      localPort: () => 3080, localWorkspaces: () => [], localSessionUpdatedAt: () => new Map(),
    }, { enableNativeProxy: false, enableTunnels: false })
    registries.push(value)
    return value
  }

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'app-badge-'))
    dirs.push(dir)
    return dir
  }

  it('defaults to off/actionable/dot-off on non-macOS and persists the choices', () => {
    const dir = tempDir()
    const first = registry(dir)
    expect(first.ui()).toMatchObject({
      appBadge: false,
      appBadgeMetric: 'actionable',
      appBadgeDotForRunning: false,
      fleetSummary: false,
    })
    first.updateUiPreferences({ appBadge: true, appBadgeMetric: 'actionable', appBadgeDotForRunning: false, fleetSummary: true })
    expect(first.snapshot().ui).toMatchObject({
      appBadge: true,
      appBadgeMetric: 'actionable',
      appBadgeDotForRunning: false,
      fleetSummary: true,
    })
    first.dispose()

    const reloaded = registry(dir)
    expect(reloaded.ui()).toMatchObject({
      appBadge: true,
      appBadgeMetric: 'actionable',
      appBadgeDotForRunning: false,
      fleetSummary: true,
    })
  })

  it('enables appBadge by default on macOS Desktop hosts', () => {
    const dir = tempDir()
    const instance = new DeviceRegistry(join(dir, 'devices.json'), join(dir, 'secrets.json'), {
      localPort: () => 3080,
      macStatusAvailable: true,
    }, { enableTunnels: false })
    registries.push(instance)
    expect(instance.ui()).toMatchObject({
      appBadge: true,
      appBadgeMetric: 'actionable',
      appBadgeDotForRunning: false,
    })
  })

  it('sanitizes an unknown metric back to the previously persisted one', () => {
    const registryInstance = registry(tempDir())
    registryInstance.updateUiPreferences({ appBadgeMetric: 'running' })
    registryInstance.updateUiPreferences({ appBadgeMetric: 'grid' as never })
    expect(registryInstance.ui().appBadgeMetric).toBe('running')
  })

  it('rejects malformed control-plane values', () => {
    expect(() => parseControlPlaneRequest({
      action: 'setUiPreferences',
      payload: { appBadgeMetric: 'grid' },
    })).toThrow('appBadgeMetric must be one of unread, pending, actionable, failed, running')
    expect(() => parseControlPlaneRequest({
      action: 'setUiPreferences',
      payload: { appBadge: 1 },
    })).toThrow('appBadge must be an optional boolean')
    expect(() => parseControlPlaneRequest({
      action: 'setUiPreferences',
      payload: { appBadgeMetric: 'pending', appBadge: true, appBadgeDotForRunning: false, fleetSummary: true },
    })).not.toThrow()
  })
})
