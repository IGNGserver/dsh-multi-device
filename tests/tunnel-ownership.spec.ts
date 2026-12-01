/**
 * SSH tunnel ownership and readiness regression suite.
 *
 * A persistent ControlMaster would fork into the background after binding the
 * forward, so the spawned ssh exits 0 while the tunnel is actually up. The
 * readiness probe must not report that as failure, and tunnels must never ask
 * for multiplexing in the first place.
 */
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveSshConfigForTransport } from '../src/host/ssh-config.ts'
import {
  buildSystemSshArgs,
  setSshSpawn,
  SshTunnel,
  sshExecMultiplexArgs,
  waitForLocalForwardReady,
} from '../src/host/tunnel.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  setSshSpawn(null)
  vi.restoreAllMocks()
  while (cleanups.length > 0) await cleanups.pop()!()
})

function fakeChild(): EventEmitter & { kill: ReturnType<typeof vi.fn>; stderr: EventEmitter } {
  const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn>; stderr: EventEmitter }
  child.kill = vi.fn(() => true)
  child.stderr = new EventEmitter()
  return child
}

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return (server.address() as AddressInfo).port
}

function close(server: Server): Promise<void> {
  return new Promise<void>(resolve => {
    if (!server.listening) { resolve(); return }
    server.close(() => resolve())
  })
}

/** Reserve then release a loopback port so a later listener can take it. */
async function freePort(): Promise<number> {
  const probe = createServer()
  const port = await listen(probe)
  await close(probe)
  return port
}

async function lateListen(port: number, delayMs: number): Promise<Server> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => resolve())
    }, delayMs)
  })
  return server
}

describe('tunnel ssh ownership', () => {
  it('keeps ControlMaster multiplexing for short exec commands only', () => {
    if (process.platform === 'win32') return
    const execArgs = sshExecMultiplexArgs()
    expect(execArgs).toContain('ControlMaster=auto')
    expect(execArgs).toContain('ControlPersist=60')

    const transport = { kind: 'ssh' as const, host: 'owned-host' }
    const resolved = resolveSshConfigForTransport(transport)
    const tunnelArgs = buildSystemSshArgs(transport, resolved, 41234)
    const joined = tunnelArgs.join(' ')
    expect(tunnelArgs).toContain('ControlMaster=no')
    expect(joined).not.toContain('ControlMaster=auto')
    expect(joined).not.toContain('ControlPersist=60')
    expect(joined).not.toContain('ControlPath=')
  })
})

describe('local forward readiness', () => {
  it('accepts exit 0 when the forward is already reachable', async () => {
    const server = createServer()
    const port = await listen(server)
    cleanups.push(() => close(server))
    const child = fakeChild()
    const pending = waitForLocalForwardReady(child as never, port, 5_000)
    setImmediate(() => child.emit('exit', 0))
    await expect(pending).resolves.toEqual({ ok: true })
  })

  it('fails when exit 0 leaves no reachable forward and names the config cause', async () => {
    const port = await freePort()
    const child = fakeChild()
    const pending = waitForLocalForwardReady(child as never, port, 5_000)
    setImmediate(() => child.emit('exit', 0))
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('code 0')
      expect(result.error).toContain('ControlMaster')
    }
  })

  it('reports a non-zero exit immediately', async () => {
    const child = fakeChild()
    const startedAt = Date.now()
    const pending = waitForLocalForwardReady(child as never, 1, 5_000)
    setImmediate(() => child.emit('exit', 255))
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('exited early with code 255')
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('reports a spawn error without waiting for the timeout', async () => {
    const child = fakeChild()
    const pending = waitForLocalForwardReady(child as never, 1, 5_000)
    setImmediate(() => child.emit('error', new Error('spawn ssh ENOENT')))
    await expect(pending).resolves.toEqual({ ok: false, error: 'spawn ssh ENOENT' })
  })

  it('keeps polling while ssh is alive and the forward comes up late', async () => {
    const port = await freePort()
    const child = fakeChild()
    const pending = waitForLocalForwardReady(child as never, port, 5_000)
    const late = await lateListen(port, 60)
    cleanups.push(() => close(late))
    await expect(pending).resolves.toEqual({ ok: true })
  })

  it('times out when no forward ever appears', async () => {
    const port = await freePort()
    const child = fakeChild()
    const result = await waitForLocalForwardReady(child as never, port, 150)
    expect(result).toEqual({ ok: false, error: 'timed out waiting for SSH local port forward' })
  })
})

describe('SshTunnel system-ssh lifecycle', () => {
  it('spawns a self-owned tunnel and reaches up state', async () => {
    const calls: string[][] = []
    let child: ReturnType<typeof fakeChild> | undefined
    setSshSpawn((_command, args) => {
      calls.push([...args])
      child = fakeChild()
      const spec = args[args.indexOf('-L') + 1] ?? ''
      const port = Number(spec.split(':')[1])
      // Present a reachable loopback listener shortly after the spawn returns,
      // mimicking ssh binding the forward while staying in the foreground.
      const server = createServer()
      setTimeout(() => { void listen(server, port) }, 10)
      cleanups.push(() => close(server))
      return child as never
    })
    const tunnel = new SshTunnel({ kind: 'ssh', host: 'fixture-owned-host' }, () => {})
    await tunnel.start()
    try {
      expect(tunnel.status().state).toBe('up')
      expect(tunnel.baseUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      const args = calls[0]!.join(' ')
      expect(args).toContain('ControlMaster=no')
      expect(args).not.toContain('ControlPersist')
    } finally {
      tunnel.stop()
    }
    expect(child!.kill).toHaveBeenCalled()
  })
})
