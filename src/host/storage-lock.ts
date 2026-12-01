/** Conservative process-owned lock files with dead-local-owner recovery. */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { link, open, readFile, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'

interface LockMetadata {
  readonly version: 1
  readonly pid: number
  readonly hostname: string
  readonly owner: string
  readonly createdAt: number
}
export interface StorageLockLease { readonly owner: string; release(): void }
export interface AsyncStorageLockLease { readonly owner: string; release(): Promise<void> }

/**
 * A lease only spans one small-file write, so a lock older than this cannot
 * still belong to a live writer. `kill(pid, 0)` alone is not proof of life:
 * macOS and Linux recycle freed PIDs, so the next process that receives a
 * crashed writer's PID makes its stale lock look alive forever. The age ceiling
 * is the one bound that survives PID reuse, `EPERM` and unreadable `/proc`.
 */
const LOCK_MAX_HOLD_MS = 10 * 60_000
/** Wall-clock slack when comparing a PID's start time with the lock's `createdAt`. */
const PID_START_SLACK_MS = 5_000

let pidStartedAtProbe: (pid: number) => number | undefined = readPidStartedAt

/** Test seam: override the PID start-time probe; pass `null` to restore production. */
export function setPidStartedAtProbe(probe: ((pid: number) => number | undefined) | null): void {
  pidStartedAtProbe = probe ?? readPidStartedAt
}

/**
 * Read one PID's wall-clock start time with the platform `ps`.
 * Returns `undefined` whenever the process is gone, unreadable or unsupported
 * (Windows has no `ps`), leaving the age ceiling as the recovery backstop.
 */
function readPidStartedAt(pid: number): number | undefined {
  if (process.platform === 'win32') return undefined
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    })
    const startedAt = Date.parse(output.trim())
    return Number.isFinite(startedAt) ? startedAt : undefined
  } catch {
    return undefined
  }
}

function metadata(owner = randomUUID()): LockMetadata {
  return { version: 1, pid: process.pid, hostname: hostname(), owner, createdAt: Date.now() }
}
function serialize(value: LockMetadata): string { return JSON.stringify(value) }
function parse(text: string): LockMetadata | undefined {
  try {
    const value = JSON.parse(text) as Partial<LockMetadata>
    if (value.version !== 1 || !Number.isSafeInteger(value.pid) || value.pid! <= 0 ||
      typeof value.hostname !== 'string' || typeof value.owner !== 'string' || value.owner.length < 8 ||
      !Number.isFinite(value.createdAt)) return undefined
    return value as LockMetadata
  } catch { return undefined }
}
function deadLocalOwner(value: LockMetadata | undefined): boolean {
  if (value === undefined || value.hostname !== hostname()) return false
  if (Date.now() - value.createdAt > LOCK_MAX_HOLD_MS) return true
  try { process.kill(value.pid, 0); } catch (error) {
    // ESRCH means the owner is gone. EPERM means the PID exists under another
    // user, which cannot be our writer either, but the age ceiling above is a
    // safer bound than stealing it on the spot.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
  // The PID exists, but that no longer proves it is the writer that took the
  // lock: a recycled PID belongs to an unrelated process. A process that
  // started after the lock was written cannot have created it.
  const startedAt = pidStartedAtProbe(value.pid)
  return startedAt !== undefined && startedAt > value.createdAt + PID_START_SLACK_MS
}
function readSync(path: string): LockMetadata | undefined | null {
  try { return parse(readFileSync(path, 'utf8')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; return undefined }
}
async function readAsync(path: string): Promise<LockMetadata | undefined | null> {
  try { return parse(await readFile(path, 'utf8')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; return undefined }
}
function removeIfOwnerSync(path: string, owner: string): void {
  if (readSync(path)?.owner !== owner) return
  try { unlinkSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
async function removeIfOwnerAsync(path: string, owner: string): Promise<void> {
  if ((await readAsync(path))?.owner !== owner) return
  try { await unlink(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

/**
 * Hard links let a complete metadata document appear atomically at the lock
 * path, so a writer killed between create and write cannot leave an unreadable
 * lock behind.
 *
 * The fallback is entered for *any* link error rather than a hand-maintained
 * errno list: filesystems differ on which code they report (FAT/exFAT, network
 * shares, restricted mounts), and an unlisted code would turn a missing optional
 * feature into "cannot save at all". If the lock already exists, the exclusive
 * create rethrows `EEXIST` and the caller follows the normal contention and
 * recovery path; other create failures surface as themselves.
 */

function openSyncLease(path: string): StorageLockLease {
  const owner = randomUUID()
  const text = serialize(metadata(owner))
  const temp = `${path}.${owner}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, text)
    fsyncSync(fd)
    closeSync(fd); fd = undefined
    try {
      linkSync(temp, path)
    } catch {
      // Legacy exclusive-create path for filesystems that reject hard links.
      const created = openSync(path, 'wx', 0o600)
      try { writeFileSync(created, text); fsyncSync(created) }
      catch (writeError) {
        try { closeSync(created) } finally { removeIfOwnerSync(path, owner) }
        throw writeError
      }
      closeSync(created)
    }
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* already closed */ } }
    try { unlinkSync(temp) } catch { /* the published link is separate from the temp name */ }
  }
  return { owner, release: () => { removeIfOwnerSync(path, owner) } }
}

async function openAsyncLease(path: string): Promise<AsyncStorageLockLease> {
  const owner = randomUUID()
  const text = serialize(metadata(owner))
  const temp = `${path}.${owner}.tmp`
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, 'wx', 0o600)
    await handle.writeFile(text)
    await handle.sync()
    await handle.close(); handle = undefined
    try {
      await link(temp, path)
    } catch {
      const created = await open(path, 'wx', 0o600)
      try { await created.writeFile(text); await created.sync() }
      catch (writeError) {
        try { await created.close() } finally { await removeIfOwnerAsync(path, owner) }
        throw writeError
      }
      await created.close()
    }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    await unlink(temp).catch(() => { /* best-effort temp cleanup */ })
  }
  return { owner, release: async () => { await removeIfOwnerAsync(path, owner) } }
}

/** Rename a confirmed dead local lock aside; invalid/remote/alive files remain untouched. */
function recoverDeadLocalSync(path: string): boolean {
  const current = readSync(path)
  if (current === null) return true
  if (!deadLocalOwner(current)) return false
  const quarantine = `${path}.stale-${randomUUID()}`
  try { renameSync(path, quarantine) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
  try { unlinkSync(quarantine) } catch { /* Diagnosable residue does not relock the primary path. */ }
  return true
}
async function recoverDeadLocalAsync(path: string): Promise<boolean> {
  const current = await readAsync(path)
  if (current === null) return true
  if (!deadLocalOwner(current)) return false
  const quarantine = `${path}.stale-${randomUUID()}`
  try { await rename(path, quarantine) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
  try { await unlink(quarantine) } catch { /* Best-effort quarantine cleanup. */ }
  return true
}
function recoveryGuardSync(lock: string): StorageLockLease | undefined {
  const path = `${lock}.recovery`
  try { return openSyncLease(path) } catch { /* Try a dead guard once below. */ }
  if (!recoverDeadLocalSync(path)) return undefined
  try { return openSyncLease(path) } catch { return undefined }
}
async function recoveryGuardAsync(lock: string): Promise<AsyncStorageLockLease | undefined> {
  const path = `${lock}.recovery`
  try { return await openAsyncLease(path) } catch { /* Try a dead guard once below. */ }
  if (!(await recoverDeadLocalAsync(path))) return undefined
  try { return await openAsyncLease(path) } catch { return undefined }
}
function recoverWithGuardSync(lock: string): boolean {
  const guard = recoveryGuardSync(lock)
  if (guard === undefined) return false
  try { return recoverDeadLocalSync(lock) } finally { guard.release() }
}
async function recoverWithGuardAsync(lock: string): Promise<boolean> {
  const guard = await recoveryGuardAsync(lock)
  if (guard === undefined) return false
  try { return await recoverDeadLocalAsync(lock) } finally { await guard.release() }
}

function describeLock(path: string): string {
  const current = readSync(path)
  if (current === null) return 'the lock file disappeared while it was being inspected'
  if (current === undefined) return 'lock contents are unreadable; verify no writer holds it before removing the file'
  const ageSeconds = Math.max(0, Math.round((Date.now() - current.createdAt) / 1000))
  return `lock held by pid ${current.pid} on ${current.hostname} since ${new Date(current.createdAt).toISOString()} (${ageSeconds}s ago)`
}
function busy(path: string): Error {
  return new Error(`Storage is busy at ${path}; ${describeLock(path)}. Retry after the other writer finishes`)
}
function isContention(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'
}
function createFailure(path: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(`Cannot create storage lock at ${path}: ${detail}`)
}

/** Read-only lock state for diagnostics; never recovers, creates or deletes. */
export interface StorageLockInspection {
  readonly path: string
  readonly present: boolean
  readonly readable: boolean
  readonly stale: boolean
  readonly ownerPid?: number
  readonly hostname?: string
  readonly createdAt?: number
  readonly ageMs?: number
}

/**
 * Describe one lock file without touching it.
 *
 * `stale` uses the same continuation rules as recovery, so a support report says
 * exactly whether the next write would self-heal or fail. A lock that cannot be
 * parsed is reported as present but unreadable, never as stale: it is only
 * cleared after a human confirms that no writer exists.
 */
export function inspectStorageLock(path: string): StorageLockInspection {
  const current = readSync(path)
  if (current === null) return { path, present: false, readable: false, stale: false }
  if (current === undefined) return { path, present: true, readable: false, stale: false }
  return {
    path,
    present: true,
    readable: true,
    stale: deadLocalOwner(current),
    ownerPid: current.pid,
    hostname: current.hostname,
    createdAt: current.createdAt,
    ageMs: Math.max(0, Date.now() - current.createdAt),
  }
}

export interface StorageLockSweepResult {
  readonly path: string
  readonly action: 'absent' | 'recovered' | 'busy'
  readonly detail?: string
}

/**
 * Best-effort recovery for Host activation: clear a lock proven dead, but never
 * steal a live, foreign or unreadable one. Callers log the result, they do not
 * fail activation over it.
 */
export function sweepStorageLock(path: string): StorageLockSweepResult {
  if (!existsSync(path)) return { path, action: 'absent' }
  try {
    return recoverWithGuardSync(path)
      ? { path, action: 'recovered' }
      : { path, action: 'busy', detail: describeLock(path) }
  } catch (error) {
    return { path, action: 'busy', detail: error instanceof Error ? error.message : String(error) }
  }
}
export async function sweepStorageLockAsync(path: string): Promise<StorageLockSweepResult> {
  if (!existsSync(path)) return { path, action: 'absent' }
  try {
    return (await recoverWithGuardAsync(path))
      ? { path, action: 'recovered' }
      : { path, action: 'busy', detail: describeLock(path) }
  } catch (error) {
    return { path, action: 'busy', detail: error instanceof Error ? error.message : String(error) }
  }
}

export function acquireStorageLock(path: string): StorageLockLease {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { return openSyncLease(path) } catch (error) {
      // Only an existing lock means another writer; permission and I/O failures
      // must surface as themselves instead of masquerading as contention.
      if (!isContention(error)) throw createFailure(path, error)
    }
    if (!recoverWithGuardSync(path)) throw busy(path)
  }
  throw busy(path)
}
export async function acquireStorageLockAsync(path: string): Promise<AsyncStorageLockLease> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { return await openAsyncLease(path) } catch (error) {
      if (!isContention(error)) throw createFailure(path, error)
    }
    if (!(await recoverWithGuardAsync(path))) throw busy(path)
  }
  throw busy(path)
}
export function assertStorageLockAvailable(path: string): void {
  if (!existsSync(path)) return
  if (!recoverWithGuardSync(path)) throw busy(path)
}
export async function assertStorageLockAvailableAsync(path: string): Promise<void> {
  if (!existsSync(path)) return
  if (!(await recoverWithGuardAsync(path))) throw busy(path)
}
