import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  acquireStorageLock,
  acquireStorageLockAsync,
  inspectStorageLock,
  setPidStartedAtProbe,
  sweepStorageLock,
} from '../src/host/storage-lock.ts'

const dirs: string[] = []

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lock-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  setPidStartedAtProbe(null)
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function lockPath(): string {
  return join(temp(), 'data.json.lock')
}

function writeLock(path: string, overrides: Record<string, unknown> = {}): void {
  writeFileSync(path, JSON.stringify({
    version: 1,
    pid: process.pid,
    hostname: hostname(),
    owner: 'fixture-owner-0001',
    createdAt: Date.now(),
    ...overrides,
  }))
}

function goneOwner(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    const error = new Error('kill ESRCH') as NodeJS.ErrnoException
    error.code = 'ESRCH'
    throw error
  })
}

function foreignOwner(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    const error = new Error('kill EPERM') as NodeJS.ErrnoException
    error.code = 'EPERM'
    throw error
  })
}

describe('storage lock creation and release', () => {
  it('publishes a complete lock atomically and leaves no temporary residue', () => {
    const path = lockPath()
    const lease = acquireStorageLock(path)
    const document = JSON.parse(readFileSync(path, 'utf8'))
    expect(document).toMatchObject({ version: 1, pid: process.pid, hostname: hostname(), owner: lease.owner })
    expect(typeof document.createdAt).toBe('number')
    expect(readdirSync(dirname(path))).toEqual([basename(path)])
    lease.release()
    expect(existsSync(path)).toBe(false)
  })

  it('reports a live, recent lock as busy with holder diagnostics and no guard residue', () => {
    const path = lockPath()
    writeLock(path)
    expect(() => acquireStorageLock(path)).toThrow('Storage is busy')
    let message = ''
    try { acquireStorageLock(path) } catch (error) { message = String(error) }
    expect(message).toContain(`pid ${process.pid}`)
    expect(message).toContain(hostname())
    expect(message).toContain('s ago')
    expect(existsSync(`${path}.recovery`)).toBe(false)
    expect(JSON.parse(readFileSync(path, 'utf8')).owner).toBe('fixture-owner-0001')
  })

  it('surfaces permission and I/O failures instead of misreporting them as contention', () => {
    const path = join(temp(), 'missing-directory', 'data.json.lock')
    expect(() => acquireStorageLock(path)).toThrow('Cannot create storage lock')
    expect(() => acquireStorageLock(path)).not.toThrow('Storage is busy')
  })
})

describe('dead local owner recovery', () => {
  it('recovers a lock whose owner PID is gone', () => {
    const path = lockPath()
    goneOwner()
    writeLock(path, { pid: 424242 })
    const lease = acquireStorageLock(path)
    expect(JSON.parse(readFileSync(path, 'utf8')).owner).toBe(lease.owner)
    lease.release()
  })

  it('recovers a lock whose owner PID was recycled by a process started after it', () => {
    const path = lockPath()
    const createdAt = Date.now() - 60_000
    writeLock(path, { createdAt })
    // The PID is alive, but the process behind it started after the lock was
    // written: this is exactly the PID-reuse stall that cannot self-heal.
    setPidStartedAtProbe(() => createdAt + 30_000)
    const lease = acquireStorageLock(path)
    expect(JSON.parse(readFileSync(path, 'utf8')).owner).toBe(lease.owner)
    lease.release()
  })

  it('recovers a lock older than the maximum hold even when its PID is alive', () => {
    const path = lockPath()
    writeLock(path, { createdAt: Date.now() - 11 * 60_000 })
    const lease = acquireStorageLock(path)
    expect(JSON.parse(readFileSync(path, 'utf8')).owner).toBe(lease.owner)
    lease.release()
  })

  it('keeps a live lock whose owner started before the lock was written', () => {
    const path = lockPath()
    const createdAt = Date.now()
    writeLock(path, { createdAt })
    setPidStartedAtProbe(() => createdAt - 60_000)
    expect(() => acquireStorageLock(path)).toThrow('Storage is busy')
  })

  it('keeps an EPERM-owned lock until the age ceiling, then recovers it', () => {
    const path = lockPath()
    foreignOwner()
    writeLock(path)
    expect(() => acquireStorageLock(path)).toThrow('Storage is busy')
    writeLock(path, { createdAt: Date.now() - 11 * 60_000 })
    const lease = acquireStorageLock(path)
    expect(JSON.parse(readFileSync(path, 'utf8')).owner).toBe(lease.owner)
    lease.release()
  })

  it('never steals a lock recorded by another host, however old', () => {
    const path = lockPath()
    writeLock(path, { hostname: 'some-other-host.invalid', createdAt: Date.now() - 3 * 24 * 60 * 60_000 })
    expect(() => acquireStorageLock(path)).toThrow('Storage is busy')
    expect(JSON.parse(readFileSync(path, 'utf8')).hostname).toBe('some-other-host.invalid')
  })

  it('clears a dead recovery guard before taking over its lock', () => {
    const path = lockPath()
    goneOwner()
    writeLock(path, { pid: 424242 })
    writeLock(`${path}.recovery`, { pid: 424243 })
    const lease = acquireStorageLock(path)
    expect(existsSync(path)).toBe(true)
    expect(existsSync(`${path}.recovery`)).toBe(false)
    lease.release()
  })

  it('keeps an unreadable lock busy and says so', () => {
    const path = lockPath()
    writeFileSync(path, 'legacy fixture')
    let message = ''
    try { acquireStorageLock(path) } catch (error) { message = String(error) }
    expect(message).toContain('Storage is busy')
    expect(message).toContain('unreadable')
    expect(readFileSync(path, 'utf8')).toBe('legacy fixture')
  })

  it('recovers dead owners through the async lease too', async () => {
    const path = lockPath()
    goneOwner()
    writeLock(path, { pid: 424242 })
    const lease = await acquireStorageLockAsync(path)
    expect(JSON.parse(readFileSync(path, 'utf8')).owner).toBe(lease.owner)
    await lease.release()
    expect(existsSync(path)).toBe(false)
  })
})

describe('activation sweep', () => {
  it('recovers a stale lock and reports a live one', () => {
    const stale = lockPath()
    writeLock(stale, { createdAt: Date.now() - 11 * 60_000 })
    expect(sweepStorageLock(stale)).toMatchObject({ action: 'recovered' })
    expect(existsSync(stale)).toBe(false)

    const live = lockPath()
    writeLock(live)
    const result = sweepStorageLock(live)
    expect(result.action).toBe('busy')
    expect(result.detail).toContain(`pid ${process.pid}`)
    expect(existsSync(live)).toBe(true)
  })

  it('reports an absent lock without creating one', () => {
    const path = lockPath()
    expect(sweepStorageLock(path)).toMatchObject({ action: 'absent' })
    expect(readdirSync(dirname(path))).toEqual([])
  })
})

describe('lock inspection', () => {
  it('reports absent, live and stale locks without touching them', () => {
    const path = lockPath()
    expect(inspectStorageLock(path)).toMatchObject({ path, present: false, readable: false, stale: false })

    writeLock(path, { createdAt: Date.now() - 11 * 60_000 })
    const stale = inspectStorageLock(path)
    expect(stale).toMatchObject({ path, present: true, readable: true, stale: true, ownerPid: process.pid })
    expect(stale.ageMs).toBeGreaterThan(10 * 60_000)
    // Inspection must never recover the lock it is describing.
    expect(existsSync(path)).toBe(true)

    writeLock(path)
    expect(inspectStorageLock(path)).toMatchObject({ present: true, readable: true, stale: false })
  })

  it('reports unreadable locks as present but never stale', () => {
    const path = lockPath()
    writeFileSync(path, 'fixture-lock')
    expect(inspectStorageLock(path)).toMatchObject({ present: true, readable: false, stale: false })
    expect(readFileSync(path, 'utf8')).toBe('fixture-lock')
  })
})

