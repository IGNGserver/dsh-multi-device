/**
 * System SSH local port-forwarding manager with an explicitly installed `ssh2` compatibility engine.
 *
 * - Default `system-ssh` spawns the OS `ssh` client (`ssh -N -L 127.0.0.1:<localPort>:<remoteBindHost>:<remotePort>`),
 *   which natively honors 100% of `~/.ssh/config` (`Host`, `ProxyJump`, `ProxyCommand`, `ControlMaster`,
 *   macOS Keychain `UseKeychain`, `IdentityAgent`, 1Password SSH Agent, `SSH_AUTH_SOCK`).
 * - `ssh2` is used only when `engine: 'ssh2'` is explicitly selected and the user
 *   installed that optional peer. A stored passphrase never changes engines.
 * - Automatically allocates a free local loopback port, verifies TCP forwarding readiness,
 *   supervises connection health, and reconnects with exponential backoff + jitter.
 *
 * @module dsh-multi-device/host/tunnel
 */
import { execFile, execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SshTransportConfig } from '../contract.ts'
import {
  expandHomePath,
  parseSshTargetSpec,
  resolveSshConfigForTransport,
  type ResolvedSshParameters,
} from './ssh-config.ts'

export type TunnelState = 'connecting' | 'up' | 'error' | 'stopped'

export const SSH2_MISSING_MESSAGE = 'The optional ssh2 engine is not installed. Use system-ssh with an SSH agent, or explicitly install ssh2 in this DSH Profile through dsh plugin and approve only its reported build scripts.'
const MAX_EXEC_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_EXEC_STDERR_BYTES = 256 * 1024

let cachedSshControlPath: string | null | undefined

/** macOS `sockaddr_un.sun_path` is 104 bytes including NUL (103 usable bytes). */
export const SSH_CONTROL_PATH_MAX_BYTES = 103
/** OpenSSH expands `%C` to a 40-char hex SHA-1 digest. */
const OPENSSH_PERCENT_C_BYTES = 40
/** OpenSSH appends `.` + a 16-char random suffix while binding before rename(). */
const OPENSSH_CONTROL_BIND_SUFFIX_BYTES = 18

/**
 * Compute worst-case UTF-8 byte length of an OpenSSH `ControlPath` template
 * after `%C` expansion and temporary bind suffix.
 */
export function expandedSshControlPathBytes(template: string): number {
  const expanded = template.replace(/%C/g, '0'.repeat(OPENSSH_PERCENT_C_BYTES))
  return Buffer.byteLength(expanded, 'utf8') + OPENSSH_CONTROL_BIND_SUFFIX_BYTES
}

/**
 * Select a private `0700` directory and `ControlPath` template whose expanded
 * socket path stays safely below macOS's 104-byte `sun_path` ceiling.
 *
 * macOS's default `os.tmpdir()` (`/var/folders/xx/.../T`, ~49 bytes) pushes
 * `<tmpdir>/dsh-md-ssh-<uid>/cm-%C` past 124 bytes once `%C` and OpenSSH's
 * bind suffix expand. Trying `tmpdir()` first and falling back to `/tmp` keeps
 * Linux `$TMPDIR` overrides working while guaranteeing macOS stays ~77 bytes.
 */
export function resolveSshControlPath(options?: {
  readonly baseDirs?: readonly string[]
  readonly uid?: number
}): string | null {
  const uid = options?.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  const uidSuffix = uid !== undefined ? String(uid) : String(process.pid)
  const rawBases = options?.baseDirs ?? [tmpdir(), '/tmp']
  const seen = new Set<string>()
  const baseDirs: string[] = []
  for (const base of rawBases) {
    if (base !== '' && !seen.has(base)) {
      seen.add(base)
      baseDirs.push(base)
    }
  }

  for (const base of baseDirs) {
    const dir = join(base, `dsh-md-${uidSuffix}`)
    const candidate = join(dir, 'cm-%C')
    if (candidate.length > 92 || expandedSshControlPathBytes(candidate) > SSH_CONTROL_PATH_MAX_BYTES) {
      continue
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      try { chmodSync(dir, 0o700) } catch { /* ignore if restricted */ }
      const stat = lstatSync(dir)
      if (!stat.isDirectory()) continue
      if (uid !== undefined && stat.uid !== uid) continue
      if ((stat.mode & 0o077) !== 0) continue
      return candidate
    } catch {
      continue
    }
  }
  return null
}

/** Reset cached `ControlPath` resolution (test seam). */
export function resetSshControlPathCacheForTest(): void {
  cachedSshControlPath = undefined
}

/**
 * Return OpenSSH multiplexing CLI flags (`ControlMaster=auto`, `ControlPersist=60`,
 * `ControlPath=...`) on POSIX platforms for **short-lived** commands only
 * (`execSshCommand`: credential read / cross-Host sync / probe).
 *
 * Never use these flags for the long-lived `SshTunnel` connection: a persist
 * master owns the port forward and daemonizes itself, so the spawned foreground
 * process exits 0 while the tunnel is up and killing it cannot close the
 * forward. See {@link buildSystemSshArgs}.
 *
 * Uses `%C` (40-char SHA-1 of `%l%h%p%r`) inside a private `0700` per-UID temp dir
 * verified to stay below macOS's 104B / Linux's 108B `sun_path` limits after
 * `%C` expansion and OpenSSH's bind suffix.
 */
export function sshExecMultiplexArgs(): string[] {
  if (process.platform === 'win32') return []
  if (cachedSshControlPath === undefined) {
    cachedSshControlPath = resolveSshControlPath()
  }
  if (cachedSshControlPath === null) return []
  return [
    '-o', 'ControlMaster=auto',
    '-o', 'ControlPersist=60',
    '-o', `ControlPath=${cachedSshControlPath}`,
  ]
}

export interface TunnelStatus {
  readonly state: TunnelState
  readonly localPort?: number
  readonly baseUrl?: string
  readonly engine?: 'system-ssh' | 'ssh2'
  readonly error?: string
  readonly attempt: number
}

/** Test seam. Production always uses `node:child_process` `spawn`. */
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

let spawnImpl: SpawnFn = nodeSpawn as unknown as SpawnFn

/** Replace or restore the process spawner. Tests pass `null` to restore. */
export function setSshSpawn(spawnFn: SpawnFn | null): void {
  spawnImpl = spawnFn ?? (nodeSpawn as unknown as SpawnFn)
}

function spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return spawnImpl(command, args, options)
}

const BACKOFF_BASE_MS = 600
const BACKOFF_MAX_MS = 15_000
const READY_TIMEOUT_MS = 15_000
/**
 * How long a readiness probe keeps trying the local port after `ssh` exited 0.
 * A tunnel that handed its forward to a daemonized ControlPersist master still
 * works, so exit 0 alone is not proof of failure; a plain failed connection is
 * reported without this grace because non-zero exits fail immediately.
 */
const EXIT_ZERO_GRACE_MS = 750
const KEEPALIVE_INTERVAL_SEC = 15

export const MAX_CONCURRENT_SSH_HANDSHAKES = 4

let maxConcurrentSshHandshakes = MAX_CONCURRENT_SSH_HANDSHAKES
let activeSshHandshakes = 0
const sshHandshakeQueue: Array<{ grant: () => void; cancel: () => void }> = []

/** Test seam to override or reset (`null`) the global SSH handshake concurrency ceiling. */
export function setMaxConcurrentSshHandshakes(limit: number | null): void {
  maxConcurrentSshHandshakes =
    limit !== null && Number.isInteger(limit) && limit >= 1 ? limit : MAX_CONCURRENT_SSH_HANDSHAKES
  while (activeSshHandshakes < maxConcurrentSshHandshakes && sshHandshakeQueue.length > 0) {
    const next = sshHandshakeQueue.shift()!
    activeSshHandshakes += 1
    next.grant()
  }
}

function makeSshHandshakeRelease(): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    activeSshHandshakes = Math.max(0, activeSshHandshakes - 1)
    while (activeSshHandshakes < maxConcurrentSshHandshakes && sshHandshakeQueue.length > 0) {
      const next = sshHandshakeQueue.shift()!
      activeSshHandshakes += 1
      next.grant()
    }
  }
}

function tryAcquireSshHandshakeSlotSync(signal?: AbortSignal): (() => void) | undefined {
  if (signal?.aborted === true) return undefined
  if (activeSshHandshakes >= maxConcurrentSshHandshakes) return undefined
  activeSshHandshakes += 1
  return makeSshHandshakeRelease()
}

/**
 * Acquire a bounded global SSH handshake slot (`MAX_CONCURRENT_SSH_HANDSHAKES = 4`)
 * so waking 10+ SSH devices simultaneously never spikes local CPU/FD usage.
 * Resolves to an idempotent release callback, or `undefined` if `signal` aborts while queued.
 */
export function acquireSshHandshakeSlot(signal?: AbortSignal): Promise<(() => void) | undefined> {
  if (signal?.aborted === true) return Promise.resolve(undefined)

  const immediate = tryAcquireSshHandshakeSlotSync(signal)
  if (immediate !== undefined) return Promise.resolve(immediate)

  return new Promise<(() => void) | undefined>((resolve) => {
    const entry = {
      grant: () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(makeSshHandshakeRelease())
      },
      cancel: () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(undefined)
      },
    }
    const onAbort = (): void => {
      const idx = sshHandshakeQueue.indexOf(entry)
      if (idx !== -1) sshHandshakeQueue.splice(idx, 1)
      entry.cancel()
    }
    sshHandshakeQueue.push(entry)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
  })
}

/** Allocate an ephemeral free TCP port on `127.0.0.1`. */
export async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        server.close()
        reject(new Error('failed to allocate loopback port'))
        return
      }
      const port = addr.port
      server.close((err) => {
        if (err) reject(err)
        else resolve(port)
      })
    })
  })
}

const LOOPBACK_REMOTE_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * The tunnel may only forward to the remote machine's own loopback DSH listener.
 * An arbitrary `remoteBindHost` would turn the local port into a jump into the remote LAN.
 */
export function assertLoopbackForward(transport: SshTransportConfig): { host: string; port: number } {
  const host = (transport.remoteBindHost ?? '127.0.0.1').trim()
  const port = transport.remotePort ?? 3080
  if (!LOOPBACK_REMOTE_HOSTS.has(host.toLowerCase())) {
    throw new Error(`SSH remote bind host must be loopback (127.0.0.1, localhost, or ::1), got ${host}`)
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`SSH remote DSH port must be an integer between 1 and 65535, got ${String(port)}`)
  }
  return { host: host.toLowerCase() === '[::1]' ? '::1' : host, port }
}

/**
 * Always force `yes`. User config values such as `accept-new`, `no`, or `off`
 * must not be copied onto the command line: the tunnel later reads remote credentials.
 */
export function strictHostKeyCheckingArg(): string {
  return 'StrictHostKeyChecking=yes'
}

/** Build the CLI arguments for `ssh -N -L ...` given transport and resolved parameters. */
export function buildSystemSshArgs(
  transport: SshTransportConfig,
  resolved: ResolvedSshParameters,
  localPort: number,
): string[] {
  const forward = assertLoopbackForward(transport)
  const parsedSpec = parseSshTargetSpec(transport.host)

  const args: string[] = [
    '-N',
    '-T',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'BatchMode=yes',
    '-o', `ServerAliveInterval=${resolved.serverAliveInterval ?? KEEPALIVE_INTERVAL_SEC}`,
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
    '-o', strictHostKeyCheckingArg(),
    // The tunnel must own its connection. With `ControlMaster=auto` +
    // `ControlPersist`, OpenSSH forks the persist master into the background
    // after binding the forward and the foreground process exits 0: the
    // readiness probe then reports "ssh exited early with code 0" for a working
    // tunnel, and `teardown()` kills a process that no longer owns the forward.
    '-o', 'ControlMaster=no',
    ...(transport.compress === true
      ? ['-o', 'Compression=yes']
      : transport.compress === false
        ? ['-o', 'Compression=no']
        : []),
    '-L', `127.0.0.1:${localPort}:${forward.host}:${forward.port}`,
  ]

  const explicitPort = transport.port ?? parsedSpec.port
  if (explicitPort !== undefined) {
    args.push('-p', String(explicitPort))
  }

  const explicitUser = transport.username?.trim() || parsedSpec.username
  if (explicitUser !== undefined && explicitUser !== '') {
    args.push('-l', explicitUser)
  }

  if (transport.privateKeyPath !== undefined && transport.privateKeyPath.trim() !== '') {
    args.push('-i', expandHomePath(transport.privateKeyPath.trim()))
    args.push('-o', 'IdentitiesOnly=yes')
  }

  if (transport.proxyJump !== undefined && transport.proxyJump.trim() !== '') {
    args.push('-J', transport.proxyJump.trim())
  }

  // Pass the original Host alias (or hostname) so `ssh` applies `~/.ssh/config` Host blocks natively!
  args.push(parsedSpec.host)
  return args
}

/**
 * Execute a quick non-interactive command on the remote host over SSH (`system-ssh` or `ssh2`).
 * Used only for read-only discovery (e.g. `.git/config` remote URLs and `.credentials.yaml` bootstrap).
 */
export async function execSshCommand(
  transport: SshTransportConfig,
  command: string,
  timeoutMs = 8_000,
  signal?: AbortSignal,
): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  if (signal?.aborted === true) return { ok: false, error: 'ssh command aborted' }
  const resolved = resolveSshConfigForTransport(transport)
  const useSsh2 = transport.engine === 'ssh2'

  if (useSsh2 && (resolved.proxyJump !== undefined || resolved.proxyCommand !== undefined)) {
    return {
      ok: false,
      error: 'ssh2 engine cannot honor ProxyJump/ProxyCommand; use system-ssh with an SSH agent',
    }
  }

  const releaseSlot = tryAcquireSshHandshakeSlotSync(signal) ?? (await acquireSshHandshakeSlot(signal))
  if (releaseSlot === undefined || Boolean(signal?.aborted)) {
    releaseSlot?.()
    return { ok: false, error: 'ssh command aborted' }
  }

  if (useSsh2) {
    try {
      return await execViaSsh2(transport, resolved, command, timeoutMs, signal)
    } finally {
      releaseSlot()
    }
  }

  const parsedSpec = parseSshTargetSpec(transport.host)
  const args: string[] = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=6',
    '-o', strictHostKeyCheckingArg(),
    ...sshExecMultiplexArgs(),
    ...(transport.compress === true
      ? ['-o', 'Compression=yes']
      : transport.compress === false
        ? ['-o', 'Compression=no']
        : []),
  ]
  const explicitPort = transport.port ?? parsedSpec.port
  if (explicitPort !== undefined) args.push('-p', String(explicitPort))
  const explicitUser = transport.username?.trim() || parsedSpec.username
  if (explicitUser !== undefined && explicitUser !== '') args.push('-l', explicitUser)
  const explicitIdentity = transport.privateKeyPath?.trim()
  if (explicitIdentity !== undefined && explicitIdentity !== '') {
    args.push('-i', expandHomePath(explicitIdentity))
    args.push('-o', 'IdentitiesOnly=yes')
  }
  if (transport.proxyJump !== undefined && transport.proxyJump.trim() !== '') {
    args.push('-J', transport.proxyJump.trim())
  }
  args.push(parsedSpec.host, command)

  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined
    const proc = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const onAbort = (): void => {
      try { proc.kill('SIGKILL') } catch { /* already exited */ }
      finish({ ok: false, error: 'ssh command aborted' })
    }
    const finish = (res: { ok: true; stdout: string } | { ok: false; error: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      if (exitDrainTimer !== undefined) clearTimeout(exitDrainTimer)
      signal?.removeEventListener('abort', onAbort)
      releaseSlot()
      resolve(res)
    }
    const completeWithCode = (code: number | null): void => {
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code === 0) finish({ ok: true, stdout: Buffer.concat(stdoutChunks).toString('utf8') })
      else finish({ ok: false, error: stderr.trim() || `ssh exited with code ${String(code)}` })
    }
    const timer = setTimeout(() => {
      try { proc.kill('SIGTERM') } catch { /* ignore */ }
    }, timeoutMs)
    // A stuck ProxyCommand can ignore SIGTERM. Escalate so the promise settles.
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
      finish({ ok: false, error: 'ssh command timed out' })
    }, timeoutMs + 500)
    if (signal?.aborted === true) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > MAX_EXEC_STDOUT_BYTES) {
        try { proc.kill('SIGKILL') } catch { /* already exited */ }
        finish({ ok: false, error: 'ssh command exceeded its stdout limit' })
        return
      }
      stdoutChunks.push(chunk)
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength
      if (stderrBytes > MAX_EXEC_STDERR_BYTES) {
        try { proc.kill('SIGKILL') } catch { /* already exited */ }
        finish({ ok: false, error: 'ssh command exceeded its stderr limit' })
        return
      }
      stderrChunks.push(chunk)
    })
    proc.on('error', (err) => {
      finish({ ok: false, error: err.message })
    })
    // When OpenSSH spawns a background ControlPersist mux master, that child
    // can inherit stdio pipe FDs and delay 'close'. If 'close' does not fire
    // within 30ms of foreground 'exit', detach local pipe readers and settle.
    proc.on('exit', (code) => {
      if (settled || exitDrainTimer !== undefined) return
      exitDrainTimer = setTimeout(() => {
        exitDrainTimer = undefined
        ;(proc.stdout as unknown as { destroy?: () => void } | null)?.destroy?.()
        ;(proc.stderr as unknown as { destroy?: () => void } | null)?.destroy?.()
        completeWithCode(code)
      }, 30)
      exitDrainTimer.unref?.()
    })
    proc.on('close', (code) => {
      completeWithCode(code)
    })
  })
}

async function execViaSsh2(
  transport: SshTransportConfig,
  resolved: ResolvedSshParameters,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  let ClientCtor: new () => Ssh2ClientLike
  try {
    const mod = (await import('ssh2')) as unknown as { Client: new () => Ssh2ClientLike }
    ClientCtor = mod.Client
  } catch {
    return { ok: false, error: SSH2_MISSING_MESSAGE }
  }

  let privateKey: Buffer | undefined
  for (const keyPath of resolved.identityFiles) {
    if (existsSync(keyPath)) {
      try {
        privateKey = readFileSync(keyPath)
        break
      } catch {
        // Try next key
      }
    }
  }

  return new Promise((resolve) => {
    const conn = new ClientCtor()
    let settled = false
    const onAbort = (): void => finish({ ok: false, error: 'ssh2 exec aborted' })
    const finish = (res: { ok: true; stdout: string } | { ok: false; error: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try {
        if (conn.destroy !== undefined) conn.destroy()
        else conn.end()
      } catch { /* already closed */ }
      resolve(res)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'ssh2 exec timed out' }), timeoutMs)
    if (signal?.aborted === true) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })

    conn.on('ready', () => {
      conn.exec?.(command, (err, stream) => {
        if (err || !stream) {
          finish({ ok: false, error: err?.message ?? 'ssh2 exec failed' })
          return
        }
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        stream.on('data', (data: Buffer) => {
          stdoutBytes += data.byteLength
          if (stdoutBytes > MAX_EXEC_STDOUT_BYTES) {
            finish({ ok: false, error: 'ssh2 exec exceeded its stdout limit' })
            return
          }
          stdoutChunks.push(data)
        })
        stream.stderr?.on('data', (data: Buffer) => {
          stderrBytes += data.byteLength
          if (stderrBytes > MAX_EXEC_STDERR_BYTES) {
            finish({ ok: false, error: 'ssh2 exec exceeded its stderr limit' })
            return
          }
          stderrChunks.push(data)
        })
        stream.on('close', (code: number) => {
          const stderr = Buffer.concat(stderrChunks).toString('utf8')
          if (code === 0) finish({ ok: true, stdout: Buffer.concat(stdoutChunks).toString('utf8') })
          else finish({ ok: false, error: stderr.trim() || `ssh2 command exited ${String(code)}` })
        })
      })
    })
    conn.on('error', (err) => finish({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    conn.connect({
      host: resolved.hostName,
      port: resolved.port,
      username: resolved.user,
      ...(privateKey !== undefined ? { privateKey } : {}),
      ...(transport.passphrase !== undefined ? { passphrase: transport.passphrase } : {}),
      ...(process.env.SSH_AUTH_SOCK !== undefined ? { agent: process.env.SSH_AUTH_SOCK } : {}),
      ...(transport.compress !== undefined ? { compress: transport.compress } : {}),
      hostVerifier: (key: Buffer) => verifySsh2HostKey(resolved.hostName, resolved.port, key),
      readyTimeout: timeoutMs,
    })
  })
}

interface Ssh2StreamLike extends NodeJS.ReadWriteStream {
  stderr?: NodeJS.ReadableStream
  on(event: string, listener: (...args: any[]) => void): this
}

interface Ssh2ClientLike {
  on(event: string, handler: (...args: unknown[]) => void): this
  connect(config: Record<string, unknown>): void
  forwardOut(
    srcIp: string,
    srcPort: number,
    dstIp: string,
    dstPort: number,
    cb: (err: Error | undefined, stream: NodeJS.ReadWriteStream) => void,
  ): void
  exec?(command: string, cb: (err: Error | undefined, stream?: Ssh2StreamLike) => void): void
  end(): void
  destroy?(): void
}

/**
 * Managed SSH local-forward tunnel with automatic supervision and exponential backoff.
 */
export class SshTunnel {
  private state: TunnelState = 'connecting'
  private localPort: number | undefined
  private activeEngine: 'system-ssh' | 'ssh2' | undefined
  private lastError: string | undefined
  private stopped = false
  private attempt = 0
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private sshProc: ChildProcess | undefined
  private ssh2Conn: Ssh2ClientLike | undefined
  private ssh2Server: Server | undefined
  private readonly sockets = new Set<Socket>()
  /** Monotonic generation so a late `close`/`fail` cannot tear down a newer tunnel. */
  private generation = 0
  private openInFlight = false
  private openAbort: AbortController | undefined

  constructor(
    private transport: SshTransportConfig,
    private readonly notify: () => void,
  ) {}

  /** Update transport parameters (e.g. adaptive compression) for future tunnel handshakes. */
  updateTransport(next: SshTransportConfig): void {
    this.transport = next
  }

  baseUrl(): string | undefined {
    return this.localPort === undefined || this.state !== 'up'
      ? undefined
      : `http://127.0.0.1:${this.localPort}`
  }

  status(): TunnelStatus {
    return {
      state: this.state,
      ...(this.localPort !== undefined ? { localPort: this.localPort } : {}),
      ...(this.baseUrl() !== undefined ? { baseUrl: this.baseUrl() } : {}),
      ...(this.activeEngine !== undefined ? { engine: this.activeEngine } : {}),
      ...(this.lastError !== undefined ? { error: this.lastError } : {}),
      attempt: this.attempt,
    }
  }

  /** Fast local liveness check of the tunnel child process and loopback port listener. */
  async verifyReachable(timeoutMs = 600): Promise<boolean> {
    if (this.stopped || this.state !== 'up' || this.localPort === undefined) return false
    if (this.sshProc !== undefined && this.sshProc.exitCode !== null) return false
    return tryTcpConnect(this.localPort, timeoutMs)
  }

  /** Tear down a hung/dead tunnel immediately and open a fresh forward without waiting on retry backoff. */
  async restartNow(): Promise<void> {
    if (this.stopped) return
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    this.generation += 1
    this.openInFlight = false
    this.teardown()
    this.attempt = 0
    this.state = 'connecting'
    await this.open()
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.open()
  }

  stop(): void {
    this.stopped = true
    this.generation += 1
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    this.teardown()
    this.state = 'stopped'
    this.notify()
  }

  /** Kill a child and wait until it exits, escalating to SIGKILL. */
  private killChild(proc: ChildProcess): void {
    proc.removeAllListeners()
    try { proc.kill('SIGTERM') } catch { /* ignore */ }
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
    }, 400)
    proc.once('close', () => clearTimeout(killTimer))
    if (killTimer.unref) killTimer.unref()
  }

  private teardown(): void {
    this.openAbort?.abort()
    this.openAbort = undefined

    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()

    if (this.sshProc !== undefined) {
      const proc = this.sshProc
      this.sshProc = undefined
      this.killChild(proc)
    }

    if (this.ssh2Server !== undefined) {
      try { this.ssh2Server.close() } catch { /* ignore */ }
      this.ssh2Server = undefined
    }

    if (this.ssh2Conn !== undefined) {
      const conn = this.ssh2Conn
      this.ssh2Conn = undefined
      try { conn.end() } catch { conn.destroy?.() }
    }

    this.localPort = undefined
  }

  private scheduleRetry(generation: number): void {
    if (this.stopped || generation !== this.generation || this.retryTimer !== undefined) return
    const exponent = Math.min(this.attempt, 8)
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_MAX_MS)
    this.attempt += 1
    const jitter = Math.floor(Math.random() * Math.min(delay, 1_000))
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      if (generation !== this.generation || this.stopped) return
      void this.open()
    }, delay + jitter)
  }

  private fail(message: string, generation: number, retryable = true): void {
    if (generation !== this.generation || this.stopped) return
    this.lastError = message
    this.state = 'error'
    this.generation += 1
    this.teardown()
    this.notify()
    if (retryable) this.scheduleRetry(this.generation)
  }

  private async open(): Promise<void> {
    if (this.stopped || this.openInFlight || this.state === 'up') return
    const generation = this.generation
    this.openInFlight = true
    this.state = 'connecting'
    this.notify()

    try {
      await this.openOnce(generation)
    } finally {
      if (generation === this.generation) {
        this.openInFlight = false
      }
    }
  }

  private async openOnce(generation: number): Promise<void> {
    if (this.stopped || generation !== this.generation) return

    let resolved: ResolvedSshParameters
    let forward: { host: string; port: number }
    try {
      forward = assertLoopbackForward(this.transport)
      resolved = resolveSshConfigForTransport(this.transport)
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error), generation, false)
      return
    }

    const preferSsh2 = this.transport.engine === 'ssh2'
    if (preferSsh2 && (resolved.proxyJump !== undefined || resolved.proxyCommand !== undefined)) {
      this.fail(
        'ssh2 engine cannot honor ProxyJump/ProxyCommand; use system-ssh with an SSH agent',
        generation,
        false,
      )
      return
    }

    const openController = new AbortController()
    this.openAbort = openController
    const releaseSlot = await acquireSshHandshakeSlot(openController.signal)
    if (releaseSlot === undefined || this.stopped || generation !== this.generation) {
      releaseSlot?.()
      return
    }

    try {
      if (!preferSsh2) {
        await this.openWithSystemSsh(resolved, generation)
        return
      }
      await this.openWithSsh2(resolved, forward, generation)
    } finally {
      releaseSlot()
    }
  }

  private async openWithSystemSsh(resolved: ResolvedSshParameters, generation: number): Promise<boolean> {
    if (generation !== this.generation) return true
    if (
      this.transport.privateKeyPath !== undefined &&
      this.transport.privateKeyPath.trim() !== '' &&
      !existsSync(expandHomePath(this.transport.privateKeyPath.trim()))
    ) {
      this.fail(`SSH private key not found: ${this.transport.privateKeyPath}`, generation, false)
      return false
    }

    let port: number
    try {
      port = await allocateLoopbackPort()
    } catch (error) {
      this.fail(`Failed to allocate local port: ${error instanceof Error ? error.message : String(error)}`, generation)
      return false
    }
    if (generation !== this.generation || this.stopped) return true

    const args = buildSystemSshArgs(this.transport, resolved, port)
    let stderr = ''
    let proc: ChildProcess
    try {
      proc = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    } catch (error) {
      this.fail(`System OpenSSH is required; install ssh and configure an SSH agent. ${error instanceof Error ? error.message : String(error)}`, generation, false)
      return false
    }
    if (generation !== this.generation || this.stopped) {
      this.killChild(proc)
      return true
    }

    this.sshProc = proc
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 4096) stderr = stderr.slice(-4096)
    })

    const readyResult = await waitForLocalForwardReady(proc, port, READY_TIMEOUT_MS)
    if (generation !== this.generation) {
      this.killChild(proc)
      return true
    }
    if (!readyResult.ok) {
      const detail = stderr.trim() || readyResult.error
      if (!detail.includes('ENOENT')) {
        this.fail(`SSH tunnel failed (${resolved.hostName}): ${detail}`, generation)
        return true // Handled via fail+retry
      }
      this.killChild(proc)
      if (this.sshProc === proc) this.sshProc = undefined
      this.fail('System OpenSSH is required; install ssh and configure an SSH agent. No implicit ssh2 fallback is installed.', generation, false)
      return false
    }

    if (this.stopped || generation !== this.generation) {
      this.killChild(proc)
      if (this.sshProc === proc) this.sshProc = undefined
      return true
    }

    this.localPort = port
    this.activeEngine = 'system-ssh'
    this.state = 'up'
    this.lastError = undefined
    this.attempt = 0
    this.notify()

    proc.on('close', (code) => {
      if (this.stopped || this.sshProc !== proc || generation !== this.generation) return
      const msg = stderr.trim() || `ssh tunnel exited (code ${String(code)})`
      this.fail(msg, generation, true)
    })
    proc.on('error', (err) => {
      if (this.stopped || this.sshProc !== proc || generation !== this.generation) return
      this.fail(err.message, generation, true)
    })

    return true
  }

  private async openWithSsh2(
    resolved: ResolvedSshParameters,
    forward: { host: string; port: number },
    generation: number,
  ): Promise<void> {
    if (generation !== this.generation || this.stopped) return
    let ClientCtor: new () => Ssh2ClientLike
    try {
      const mod = (await import('ssh2')) as unknown as { Client: new () => Ssh2ClientLike }
      ClientCtor = mod.Client
    } catch {
      this.fail(SSH2_MISSING_MESSAGE, generation, false)
      return
    }

    let privateKey: Buffer | undefined
    if (this.transport.privateKeyPath !== undefined && this.transport.privateKeyPath.trim() !== '') {
      const keyFile = expandHomePath(this.transport.privateKeyPath.trim())
      try {
        privateKey = readFileSync(keyFile)
      } catch (error) {
        this.fail(
          `Cannot read private key ${keyFile}: ${error instanceof Error ? error.message : String(error)}`,
          generation,
          false,
        )
        return
      }
    } else {
      for (const candidate of resolved.identityFiles) {
        if (existsSync(candidate)) {
          try {
            privateKey = readFileSync(candidate)
            break
          } catch {
            // Try next key
          }
        }
      }
    }

    if (generation !== this.generation || this.stopped) return
    const conn = new ClientCtor()
    this.ssh2Conn = conn

    const connected = new Promise<void>((res, rej) => {
      conn.on('ready', () => res())
      conn.on('error', (err) => rej(err instanceof Error ? err : new Error(String(err))))
      conn.on('close', () => {
        if (!this.stopped && generation === this.generation && this.state === 'up' && this.ssh2Conn === conn) {
          this.fail('SSH connection closed', generation, true)
        }
      })
      conn.connect({
        host: resolved.hostName,
        port: resolved.port,
        username: resolved.user,
        ...(privateKey !== undefined ? { privateKey } : {}),
        ...(this.transport.passphrase !== undefined ? { passphrase: this.transport.passphrase } : {}),
        ...(process.env.SSH_AUTH_SOCK !== undefined ? { agent: process.env.SSH_AUTH_SOCK } : {}),
        ...(this.transport.compress !== undefined ? { compress: this.transport.compress } : {}),
        hostVerifier: (key: Buffer, verify?: (valid: boolean) => void) => {
          if (typeof verify === 'function') {
            void verifySsh2HostKeyAsync(resolved.hostName, resolved.port, key).then(
              verify,
              () => verify(false),
            )
            return true
          }
          return verifySsh2HostKey(resolved.hostName, resolved.port, key)
        },
        readyTimeout: READY_TIMEOUT_MS,
        keepaliveInterval: KEEPALIVE_INTERVAL_SEC * 1000,
      })
    })

    try {
      await connected
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error), generation, true)
      return
    }

    if (this.stopped || generation !== this.generation) {
      this.teardown()
      return
    }

    const server = createServer((socket: Socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => socket.destroy())
      conn.forwardOut('127.0.0.1', 0, forward.host, forward.port, (err, stream) => {
        if (err || !stream) {
          socket.destroy()
          return
        }
        socket.pipe(stream).pipe(socket)
        stream.on('error', () => socket.destroy())
      })
    })
    this.ssh2Server = server

    try {
      await new Promise<void>((res, rej) => {
        server.once('error', rej)
        server.listen(0, '127.0.0.1', () => res())
      })
    } catch (error) {
      this.fail(`Cannot bind local forward port: ${error instanceof Error ? error.message : String(error)}`, generation, true)
      return
    }

    if (generation !== this.generation || this.stopped) {
      this.teardown()
      return
    }

    const address = server.address()
    if (address === null || typeof address === 'string') {
      this.fail('Local forward server did not report a port', generation, true)
      return
    }

    this.localPort = address.port
    this.activeEngine = 'ssh2'
    this.state = 'up'
    this.lastError = undefined
    this.attempt = 0
    this.notify()
  }
}

/**
 * Wait until the spawned `ssh` exposes the local forward.
 *
 * Exit codes are handled explicitly: a non-zero exit or spawn error fails at
 * once, while exit 0 gets a short grace period. Some OpenSSH builds hand a
 * persistent master the forward and let the foreground client exit 0 before the
 * port is dialable; treating that exit as failure rejected working tunnels.
 */
export async function waitForLocalForwardReady(
  proc: ChildProcess,
  port: number,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const deadline = Date.now() + timeoutMs
  let exited: { code: number | null; error?: Error } | undefined
  let exitedAt: number | undefined
  const onExit = (code: number | null): void => { exited = { code } }
  const onError = (error: Error): void => { exited = { code: null, error } }
  proc.once('exit', onExit)
  proc.once('error', onError)

  try {
    let pollDelayMs = 10
    while (true) {
      const now = Date.now()
      if (exited !== undefined) {
        if (exited.error !== undefined) {
          return { ok: false, error: exited.error.message }
        }
        if (exited.code !== 0) {
          return { ok: false, error: `ssh exited early with code ${String(exited.code)}` }
        }
        exitedAt ??= now
        if (now - exitedAt > EXIT_ZERO_GRACE_MS || now >= deadline) {
          return {
            ok: false,
            error: 'ssh exited with code 0 before the local port forward became reachable; '
              + 'check ControlMaster/ControlPersist settings for this host',
          }
        }
      } else if (now >= deadline) {
        return { ok: false, error: 'timed out waiting for SSH local port forward' }
      }
      if (await tryTcpConnect(port, 200)) return { ok: true }
      await new Promise(r => setTimeout(r, pollDelayMs))
      pollDelayMs = Math.min(120, pollDelayMs * 2)
    }
  } finally {
    proc.removeListener('exit', onExit)
    proc.removeListener('error', onError)
  }
}

function tryTcpConnect(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      done(true)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      done(false)
    })
  })
}

/**
 * Verify an in-process `ssh2` host key against the user's `known_hosts`.
 *
 * The system `ssh` engine keeps its normal host-key policy. The fallback
 * engine must not silently accept an unknown key, so it requires a matching
 * entry and tells the user to connect once with `ssh` / `ssh-keyscan` when the
 * host is new.
 */
/**
 * Compare one `ssh-keygen -F` output line with the key ssh2 presented.
 *
 * `-F` reprints matching `known_hosts` lines, including hashed hosts
 * (`|1|salt|hash type base64`). The host token can itself contain spaces, so
 * the key is the field after the key-type token, not a fixed index. Comment
 * lines (`# Host … found`) and markers (`@cert-authority`) are not keys.
 */
export function hostKeyMatchesKnownHostsLine(line: string, key: Buffer): boolean {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('@')) return false
  const parts = trimmed.split(/\s+/)
  if (parts.length < 3) return false
  const typeIndex = parts.findIndex(part => /^(?:ssh|ecdsa|sk-ssh|sk-ecdsa)-/.test(part))
  if (typeIndex < 1 || parts[typeIndex + 1] === undefined) return false
  const knownKey = Buffer.from(parts[typeIndex + 1], 'base64')
  if (knownKey.byteLength === 0 || knownKey.byteLength !== key.byteLength) return false
  return knownKey.equals(key)
}

function verifySsh2HostKey(host: string, port: number, key: Buffer): boolean {
  const knownHosts = join(homedir(), '.ssh', 'known_hosts')
  if (!existsSync(knownHosts)) return false
  const target = port === 22 ? host : `[${host}]:${String(port)}`
  try {
    const output = execFileSync('ssh-keygen', ['-F', target, '-f', knownHosts], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of output.split(/\r?\n/)) {
      if (hostKeyMatchesKnownHostsLine(line, key)) return true
    }
  } catch {
    // Missing ssh-keygen or unknown host: reject rather than trust blindly.
  }
  return false
}

async function verifySsh2HostKeyAsync(host: string, port: number, key: Buffer): Promise<boolean> {
  const knownHosts = join(homedir(), '.ssh', 'known_hosts')
  try {
    await access(knownHosts)
  } catch {
    return false
  }
  const target = port === 22 ? host : `[${host}]:${String(port)}`
  return await new Promise<boolean>((resolve) => {
    execFile(
      'ssh-keygen',
      ['-F', target, '-f', knownHosts],
      { encoding: 'utf8', timeout: 5_000, maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (error || typeof stdout !== 'string') {
          resolve(false)
          return
        }
        for (const line of stdout.split(/\r?\n/)) {
          if (hostKeyMatchesKnownHostsLine(line, key)) {
            resolve(true)
            return
          }
        }
        resolve(false)
      },
    )
  })
}

/** One-shot tunnel probe for the "Test Connection" button. */
export async function probeSshTunnel(
  transport: SshTransportConfig,
): Promise<{ ok: true; baseUrl: string; engine: 'system-ssh' | 'ssh2'; close: () => void } | { ok: false; error: string }> {
  const tunnel = new SshTunnel(transport, () => {})
  await tunnel.start()
  const status = tunnel.status()
  const baseUrl = tunnel.baseUrl()
  if (status.state !== 'up' || baseUrl === undefined) {
    tunnel.stop()
    return { ok: false, error: status.error ?? 'SSH tunnel failed to establish' }
  }
  return {
    ok: true,
    baseUrl,
    engine: status.engine ?? 'system-ssh',
    close: () => tunnel.stop(),
  }
}
