import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type {
  AimlabEvent,
  ClusterProbeResult,
  ResourceRecord,
  ResourceStatusSnapshot,
  SshConfig,
  SshTransportMode,
  TransferProgress,
} from '../shared/types.ts'
import type { StateDatabase } from '../storage/db.ts'
import { buildLoginArgs } from './login-args.ts'
import type { RelayProgress } from './relay-files.ts'
import { probeBasic, probeEnvironment, probeExecutables, type ProbeOptions, type ProbeSnapshot } from './probe.ts'
import { remotePathQuote, shellQuote, toWslPath } from './paths.ts'
import { openWinRelay, type PtySpawner, type WinRelaySession } from './win-relay.ts'

export { parseClusterProbeOutput } from './probe.ts'
export { remotePathQuote, shellQuote, toWslPath } from './paths.ts'

export function truncateHeadTail(text: string, maxBytes = 8192): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  const half = Math.floor(maxBytes / 2) - 48
  const head = buf.subarray(0, Math.max(256, half)).toString('utf8')
  const tail = buf.subarray(buf.byteLength - Math.max(256, half)).toString('utf8')
  return `${head}\n... [truncated ${buf.byteLength - maxBytes} bytes] ...\n${tail}`
}

let cachedWslAvailable: boolean | undefined

export function detectWslAvailable(): boolean {
  if (process.platform !== 'win32') return false
  if (cachedWslAvailable !== undefined) return cachedWslAvailable
  try {
    const out = execFileSync('wsl.exe', ['-l', '-q'], { encoding: 'utf8', timeout: 2500, windowsHide: true })
    cachedWslAvailable = out.replaceAll('\0', '').trim().length > 0
  } catch {
    cachedWslAvailable = false
  }
  return cachedWslAvailable
}

export function resolveTransportMode(
  ssh: SshConfig,
  platform: NodeJS.Platform = process.platform,
  hasWsl?: boolean,
): SshTransportMode {
  if (ssh.bastionMenu) return 'win_relay'
  if (platform !== 'win32') return 'controlmaster'
  if (ssh.preferWslControlMaster !== false && (hasWsl ?? detectWslAvailable())) return 'wsl_controlmaster'
  return 'win_relay'
}

export function getControlSocketPath(
  dataDir: string,
  resourceId: string,
  mode: SshTransportMode,
): { readonly hostSocket: string; readonly sshSocket: string } {
  const hash = createHash('sha1').update(resourceId).digest('hex').slice(0, 12)
  if (mode === 'wsl_controlmaster') {
    const sock = `/tmp/aml-${hash}.sock`
    return { hostSocket: sock, sshSocket: sock }
  }
  const dir = join(dataDir, 'ssh', hash)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  const sock = join(dir, 'm.sock')
  return { hostSocket: sock, sshSocket: sock }
}

export function buildControlMasterArgs(ssh: SshConfig, socketPath: string, mode?: SshTransportMode): string[] {
  return [
    '-M',
    '-S', socketPath,
    '-o', 'ControlMaster=yes',
    '-o', 'ControlPersist=yes',
    ...buildLoginArgs(ssh, mode === 'wsl_controlmaster' ? 'wsl' : 'posix'),
  ]
}

// A missing master socket must fail locally instead of starting another SSH connection.
const REUSE_ONLY_OPTIONS = [
  '-o', 'ProxyCommand=/bin/false',
  '-o', 'ControlMaster=no',
  '-o', 'ControlPersist=no',
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=yes',
]

export function buildMuxExecArgs(
  ssh: SshConfig,
  socketPath: string,
  opts?: { readonly control?: 'check' | 'exit'; readonly tty?: boolean; readonly command?: string },
): string[] {
  const args = [
    ...REUSE_ONLY_OPTIONS,
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-S', socketPath,
  ]
  if (opts?.control) {
    args.push('-O', opts.control)
  } else if (opts?.tty) {
    args.push('-tt')
  } else {
    args.push('-T')
  }
  args.push('-l', ssh.username, '-p', String(ssh.port), ssh.host)
  if (opts?.command) {
    args.push(opts.command)
  }
  return args
}

export function buildSftpArgs(ssh: SshConfig, socketPath: string): string[] {
  return [
    ...REUSE_ONLY_OPTIONS,
    '-o', `ControlPath=${socketPath}`,
    '-P', String(ssh.port),
    '-b', '-',
    `${ssh.username}@${ssh.host}`,
  ]
}

const sftpQuote = (p: string): string => '"' + p.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'

function runSftpBatch(
  mode: SshTransportMode,
  ssh: SshConfig,
  socketPath: string,
  batchLines: readonly string[],
  timeoutMs = 600_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (batchLines.some((line) => /[\r\n\0]/.test(line))) return Promise.reject(new Error('SFTP batch paths cannot contain line breaks or NUL'))
  const sftpArgs = buildSftpArgs(ssh, socketPath)
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'sftp'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'sftp', ...sftpArgs] : sftpArgs
  return new Promise((resolve, reject) => {
    const child = spawn(bin, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      reject(new Error(`SFTP batch timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8') })
    child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout: out, stderr: err, exitCode: code ?? 1 }) })
    child.stdin.on('error', () => {})
    child.stdin.end(batchLines.join('\n') + '\n')
  })
}

function exitOf(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? 1))
  })
}

async function waitForTransfer(
  kind: string, timeoutMs: number, abort: AbortController, copy: Promise<void>, ...exits: Promise<number>[]
): Promise<number[]> {
  const timer = setTimeout(() => abort.abort(new Error(`SSH ${kind} timed out after ${timeoutMs}ms`)), timeoutMs)
  try {
    const [codes] = await Promise.all([Promise.all(exits), copy])
    return codes
  } catch (error) {
    if (!abort.signal.aborted) abort.abort(error)
    await copy.catch(() => {})
    throw abort.signal.reason
  } finally {
    clearTimeout(timer)
  }
}

async function streamFileUploadViaSsh(
  mode: SshTransportMode,
  sshArgs: string[],
  localPath: string,
  timeoutMs = 600_000,
): Promise<{ stderr: string; exitCode: number }> {
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'ssh'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'ssh', ...sshArgs] : sshArgs
  const abort = new AbortController()
  const child = spawn(bin, fullArgs, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, signal: abort.signal })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const copy = pipeline(createReadStream(localPath), child.stdin, { signal: abort.signal })
  const [exitCode] = await waitForTransfer('stream upload', timeoutMs, abort, copy, exitOf(child))
  return { stderr, exitCode }
}

async function streamFileDownloadViaSsh(
  mode: SshTransportMode,
  sshArgs: string[],
  localPath: string,
  timeoutMs = 600_000,
): Promise<{ bytes: number; stderr: string; exitCode: number }> {
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'ssh'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'ssh', ...sshArgs] : sshArgs
  const abort = new AbortController()
  const child = spawn(bin, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal: abort.signal })
  const exit = exitOf(child)
  let stderr = ''
  let bytes = 0
  child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.byteLength })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  child.stdin.on('error', () => {})
  child.stdin.end()
  const file = createWriteStream(localPath, { mode: 0o600 })
  const copy = pipeline(child.stdout, file, { signal: abort.signal })
  const [exitCode] = await waitForTransfer('stream download', timeoutMs, abort, copy, exit)
  return { bytes, stderr, exitCode }
}

// Package the user's working directory and the private launcher in a single stream.
export function tarUploadArgs(opts: Pick<SshTransferOptions, 'localPath' | 'uploadDir'>): string[] {
  return ['-czf', '-', ...(opts.uploadDir ? ['-C', opts.uploadDir, '.'] : []), '-C', opts.localPath, '.']
}

async function streamTarUploadViaSsh(
  mode: SshTransportMode,
  sshArgs: string[],
  opts: SshTransferOptions,
  timeoutMs = 600_000,
): Promise<{ bytes: number; stderr: string; exitCode: number }> {
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'ssh'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'ssh', ...sshArgs] : sshArgs
  const abort = new AbortController()
  const tar = spawn('tar', tarUploadArgs(opts), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal: abort.signal })
  const child = spawn(bin, fullArgs, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, signal: abort.signal })
  let localError = ''
  let remoteError = ''
  let bytes = 0
  tar.stdout.on('data', (chunk: Buffer) => { bytes += chunk.byteLength })
  tar.stderr.setEncoding('utf8').on('data', (chunk: string) => { localError += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { remoteError += chunk })
  const copy = pipeline(tar.stdout, child.stdin, { signal: abort.signal })
  const [tarExit, sshExit] = await waitForTransfer('tar stream', timeoutMs, abort, copy, exitOf(tar), exitOf(child))
  return { bytes, stderr: [localError, remoteError].filter(Boolean).join('\n'), exitCode: tarExit || sshExit }
}

function runCommandBinary(
  mode: SshTransportMode,
  sshArgs: string[],
  stdinData?: Buffer | string,
  timeoutMs = 60000,
): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }> {
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'ssh'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'ssh', ...sshArgs] : sshArgs
  return new Promise((resolve, reject) => {
    const child = spawn(bin, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      reject(new Error(`SSH command timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), exitCode: code ?? 1 })
    })
    child.stdin.on('error', () => {})
    if (stdinData !== undefined) {
      child.stdin.end(stdinData)
    } else {
      child.stdin.end()
    }
  })
}

const CONNECTION_CHECK_TTL_MS = 5_000
const RECONNECT_DELAY_MS = 15_000
const MAX_RECONNECT_DELAY_MS = 120_000
const RELAY_CANCEL_COOLDOWN_MS = 3_000

function reconnectDelay(failures: number): number {
  return Math.min(MAX_RECONNECT_DELAY_MS, RECONNECT_DELAY_MS * 2 ** Math.min(3, failures - 1))
}

function relayPeer(ssh: SshConfig): string {
  const address = (host: string, port: number): string =>
    JSON.stringify([host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase(), port])
  const firstJump = ssh.proxyJump?.split(',', 1)[0]?.trim()
  if (firstJump && firstJump.toLowerCase() !== 'none') {
    try {
      const jump = new URL(firstJump.startsWith('ssh://') ? firstJump : `ssh://${firstJump}`)
      if (jump.hostname) return address(jump.hostname, Number(jump.port || 22))
    } catch {
      // Let OpenSSH report malformed jump settings.
    }
  }
  return address(ssh.host.trim(), Number(ssh.port))
}

export function sshConnectionProfile(ssh: SshConfig): string {
  return JSON.stringify([
    ssh.host, ssh.port, ssh.username, ssh.authMode, ssh.identityFile?.trim() || '', ssh.proxyJump?.trim() || '',
    ssh.bastionMenu === true, ssh.preferWslControlMaster !== false,
  ])
}

function directoryUploadCommands(remotePath: string) {
  const remoteTmp = `/tmp/.aml-up-${randomUUID()}.tar.gz`
  const archive = shellQuote(remoteTmp)
  const dest = remotePathQuote(remotePath)
  const cleanup = `rm -f -- ${archive}`
  const finalize = `trap ${shellQuote(cleanup)} EXIT; gzip -t ${archive} && tar -tzf ${archive} >/dev/null && mkdir -p -- ${dest} && tar -xzf ${archive} -C ${dest}`
  return { remoteTmp, archive, cleanup, finalize }
}

function downloadDestination(localPath: string, remotePath: string): string {
  let localDestination = localPath
  if (existsSync(localDestination) && statSync(localDestination).isDirectory()) {
    const fileName = posix.basename(remotePath)
    if (!fileName || fileName === '.' || fileName === '..' || basename(fileName) !== fileName) {
      throw new Error('Remote download path does not contain a usable local file name')
    }
    localDestination = join(localDestination, fileName)
  }
  return localDestination
}

interface RelayLogin {
  readonly peer: string
  readonly failures: number
}

interface SshTransferOptions {
  readonly direction: 'upload' | 'download'
  readonly uploadDir?: string
  readonly localPath: string
  readonly remotePath: string
  readonly onProgress?: (progress: TransferProgress) => void
}

// A disconnected viewer must not affect integrity checks or abort a running transfer.
function relayProgress(opts: SshTransferOptions, uploadSize?: number, archive = false): RelayProgress | undefined {
  const notify = opts.onProgress
  if (!notify) return
  const start = performance.now()
  let last = -Infinity
  return (bytes, sourceSize, verifying) => {
    const elapsedMs = Math.round(performance.now() - start)
    if (!verifying && elapsedMs - last < 200) return
    last = elapsedMs
    const total = uploadSize ?? sourceSize
    try {
      notify({
        stage: verifying ? 'verify' : archive ? 'archive' : 'transfer', bytes, elapsedMs,
        totalBytes: total !== undefined && bytes <= total ? total : undefined,
      })
    } catch {}
  }
}

interface SshTransferResult {
  readonly ok: true
  readonly bytes?: number
  readonly method: string
}

interface SshCommandOptions {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly autoConnect?: boolean
}

interface SshCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly output: string
}

async function runInResourceQueue<T>(queue: Map<string, Promise<T>>, resourceId: string, run: () => Promise<T>): Promise<T> {
  const previous = queue.get(resourceId)
  const pending = previous ? previous.then(run, run) : run()
  queue.set(resourceId, pending)
  try {
    return await pending
  } finally {
    if (queue.get(resourceId) === pending) queue.delete(resourceId)
  }
}

export class SshManager {
  readonly db: StateDatabase
  private readonly emit: (ev: AimlabEvent) => void
  private readonly statuses = new Map<string, ResourceStatusSnapshot>()
  private readonly relays = new Map<string, WinRelaySession>()
  private readonly connectionChecks = new Map<string, {
    readonly promise: Promise<ResourceStatusSnapshot>
    readonly autoConnect: boolean
  }>()
  private readonly probes = new Map<string, {
    basic: Promise<ProbeSnapshot>
    full?: Promise<ProbeSnapshot>
    names: Set<string>
    started?: boolean
  }>()
  private readonly connectionEpochs = new Map<string, number>()
  private readonly reconnectBackoff = new Map<string, { failures: number; retryAt: number }>()
  private readonly relayLogins = new Map<string, RelayLogin>()
  private readonly relayBackoff = new Map<string, { failures: number; retryAt: number }>()
  private readonly relayTransfers = new Map<string, Promise<SshTransferResult>>()
  private readonly disconnecting = new Set<string>()
  private readonly backgroundCommands = new Map<string, Promise<SshCommandResult>>()

  constructor(db: StateDatabase, emit: (ev: AimlabEvent) => void) {
    this.db = db
    this.emit = emit
  }

  private setStatus(snapshot: ResourceStatusSnapshot): ResourceStatusSnapshot {
    this.statuses.set(snapshot.resourceId, snapshot)
    this.emit({ type: 'ssh.status', status: snapshot })
    return snapshot
  }

  private connectionEpoch(resourceId: string): number {
    return this.connectionEpochs.get(resourceId) ?? 0
  }

  private advanceConnectionEpoch(resourceId: string): number {
    const epoch = this.connectionEpoch(resourceId) + 1
    this.connectionEpochs.set(resourceId, epoch)
    return epoch
  }

  // A resource ID survives reconnects and edits. Deferred work belongs to the
  // connection on which it was requested, even when the next login looks identical.
  private connectionKey(resource: ResourceRecord): string {
    return JSON.stringify([resource.id, this.connectionEpoch(resource.id), resource.kind,
      resource.ssh && sshConnectionProfile(resource.ssh)])
  }

  private beginRelayLogin(resourceId: string, config: SshConfig): void {
    const peer = relayPeer(config)
    const backoff = this.relayBackoff.get(peer)
    if ([...this.relayLogins.values()].some((login) => login.peer === peer) || (backoff && Date.now() < backoff.retryAt)) {
      throw new Error('同一 SSH 服务已有登录请求正在进行或处于退避，请稍后再试。')
    }
    this.relayLogins.set(resourceId, { peer, failures: backoff?.failures ?? 0 })
  }

  private finishRelayLogin(resourceId: string, result: 'connected' | 'failed' | 'cancelled' | 'unstarted'): void {
    const login = this.relayLogins.get(resourceId)
    if (!login) return
    this.relayLogins.delete(resourceId)
    if (result === 'unstarted') return
    if (result === 'connected') {
      this.relayBackoff.delete(login.peer)
      return
    }
    const failures = login.failures + (result === 'failed' ? 1 : 0)
    const delay = result === 'cancelled' ? RELAY_CANCEL_COOLDOWN_MS : reconnectDelay(failures)
    this.relayBackoff.set(login.peer, { failures, retryAt: Date.now() + delay })
  }

  getResourceOrThrow(resourceId: string): ResourceRecord {
    const rec = this.db.getResource(resourceId)
    if (!rec) throw new Error(`Resource not found: ${resourceId}`)
    return rec
  }

  getStatus(resourceId: string): ResourceStatusSnapshot {
    const res = this.db.getResource(resourceId)
    if (res?.kind === 'local') {
      return { resourceId, state: 'connected', lastCheckedAt: new Date().toISOString() }
    }
    if (!res?.ssh) return { resourceId, state: 'disconnected' }
    return this.statuses.get(resourceId) ?? {
      resourceId,
      state: 'disconnected',
      transportMode: resolveTransportMode(res.ssh),
    }
  }

  getRelay(resourceId: string): WinRelaySession | undefined {
    const relay = this.relays.get(resourceId)
    if (relay && relay.isClosed()) {
      this.relays.delete(resourceId)
      return undefined
    }
    return relay
  }

  startRelaySession(
    resourceId: string,
    spawnPty: PtySpawner,
    onAuthOutput: (data: string) => void,
    relayOpts?: { readonly useWsl?: boolean },
  ): WinRelaySession {
    const res = this.getResourceOrThrow(resourceId)
    if (res.kind !== 'ssh' || !res.ssh) throw new Error(`Resource ${resourceId} is not SSH`)
    const previous = this.getRelay(resourceId)
    if (previous) throw new Error('已有 SSH 登录或复用连接，请使用当前终端或先断开连接。')
    if (this.disconnecting.has(resourceId)) throw new Error('SSH 连接正在断开，请稍后再试。')
    this.beginRelayLogin(resourceId, res.ssh)
    let session: WinRelaySession | undefined
    try {
      session = openWinRelay(spawnPty, res.ssh, onAuthOutput, (reason) => {
        if (session && this.relays.get(resourceId) === session) {
          this.relays.delete(resourceId)
          this.finishRelayLogin(resourceId, reason === 'ssh_disconnected_by_user' ? 'cancelled' : 'failed')
          this.advanceConnectionEpoch(resourceId)
          this.setStatus({
            resourceId,
            state: 'disconnected',
            transportMode: 'win_relay',
            lastCheckedAt: new Date().toISOString(),
            error: reason === 'ssh_disconnected_by_user' ? undefined : reason,
          })
        }
      }, relayOpts)
    } catch (error) {
      this.finishRelayLogin(resourceId, 'unstarted')
      throw error
    }
    if (session.isClosed()) {
      this.finishRelayLogin(resourceId, 'failed')
      this.setStatus({ resourceId, state: 'disconnected', transportMode: 'win_relay' })
    } else {
      this.relays.set(resourceId, session)
      this.markAuthenticating(resourceId, 'win_relay')
    }
    return session
  }

  markAuthenticated(resourceId: string, mode: SshTransportMode): void {
    if (mode === 'win_relay') this.finishRelayLogin(resourceId, 'connected')
    else this.reconnectBackoff.delete(resourceId)
    this.setStatus({
      resourceId,
      state: 'connected',
      transportMode: mode,
      lastCheckedAt: new Date().toISOString(),
    })
  }

  markAuthenticating(resourceId: string, mode: SshTransportMode): number {
    if (this.disconnecting.has(resourceId)) throw new Error('SSH 连接正在断开，请稍后再试。')
    const epoch = this.advanceConnectionEpoch(resourceId)
    this.setStatus({
      resourceId,
      state: 'authenticating',
      transportMode: mode,
    })
    return epoch
  }

  finishAuthentication(resourceId: string, epoch: number): void {
    const status = this.getStatus(resourceId)
    if (this.connectionEpoch(resourceId) !== epoch || status.state !== 'authenticating') return
    this.advanceConnectionEpoch(resourceId)
    this.setStatus({ resourceId, state: 'disconnected', transportMode: status.transportMode })
  }

  async checkAlive(resourceId: string, opts?: { readonly autoConnect?: boolean }): Promise<ResourceStatusSnapshot> {
    const res = this.getResourceOrThrow(resourceId)
    if (res.kind === 'local' || !res.ssh) return this.getStatus(resourceId)
    const mode = resolveTransportMode(res.ssh)
    const autoConnect = opts?.autoConnect !== false
    const current = this.getStatus(resourceId)
    if (this.disconnecting.has(resourceId)) return current
    if (current.transportMode === mode && current.state === 'connected'
      && Date.now() - Date.parse(current.lastCheckedAt ?? '') < CONNECTION_CHECK_TTL_MS
      && (mode !== 'win_relay' || this.getRelay(resourceId)?.isReady())) return current

    const pending = this.connectionChecks.get(resourceId)
    if (pending) {
      const status = await pending.promise
      if (mode !== 'win_relay' && autoConnect && !pending.autoConnect && (status.state === 'disconnected' || status.state === 'error')) {
        return this.checkAlive(resourceId, opts)
      }
      return status
    }
    const lookup = this.inspectConnection(resourceId, res.ssh, mode, autoConnect).finally(() => {
      if (this.connectionChecks.get(resourceId)?.promise === lookup) this.connectionChecks.delete(resourceId)
    })
    this.connectionChecks.set(resourceId, { promise: lookup, autoConnect })
    return lookup
  }

  private async inspectConnection(
    resourceId: string, ssh: SshConfig, mode: SshTransportMode, autoConnect: boolean,
  ): Promise<ResourceStatusSnapshot> {
    const epoch = this.connectionEpoch(resourceId)
    const stale = (): boolean => this.connectionEpoch(resourceId) !== epoch
    const status = (state: ResourceStatusSnapshot['state'], error?: string): ResourceStatusSnapshot => this.setStatus({
      resourceId, state, transportMode: mode, lastCheckedAt: new Date().toISOString(), error,
    })

    if (mode === 'win_relay') {
      const relay = this.getRelay(resourceId)
      if (!relay) return status('disconnected', this.getStatus(resourceId).error)
      if (!relay.isReady()) return status('authenticating')
      try {
        await relay.check()
        return stale() ? this.getStatus(resourceId) : status('connected')
      } catch (err) {
        return stale() ? this.getStatus(resourceId) : status('disconnected', err instanceof Error ? err.message : String(err))
      }
    }

    const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
    const args = buildMuxExecArgs(ssh, sshSocket, { control: 'check' })
    const result = await runCommandBinary(mode, args, undefined, 8000).catch(() => ({ exitCode: 1 }))
    if (stale()) return this.getStatus(resourceId)
    if (result.exitCode === 0) {
      this.reconnectBackoff.delete(resourceId)
      return status('connected')
    }
    const prior = this.getStatus(resourceId)
    if (prior.state === 'authenticating') return prior
    const backoff = this.reconnectBackoff.get(resourceId)
    if (!autoConnect || ssh.authMode !== 'key' || (backoff && Date.now() < backoff.retryAt)) {
      return prior.state === 'error' ? prior : status('disconnected')
    }
    const connectArgs = ['-f', '-N', ...buildControlMasterArgs(ssh, sshSocket, mode)]
    const connRes = await runCommandBinary(mode, connectArgs, undefined, 20000).catch((error) => ({
      exitCode: 1, stderr: Buffer.from(String(error)),
    }))
    if (stale()) return this.getStatus(resourceId)
    if (connRes.exitCode === 0) {
      this.reconnectBackoff.delete(resourceId)
      return status('connected')
    }
    const failures = (backoff?.failures ?? 0) + 1
    this.reconnectBackoff.set(resourceId, { failures, retryAt: Date.now() + reconnectDelay(failures) })
    return status('error', connRes.stderr.toString('utf8').trim() || 'Key authentication failed')
  }

  async exec(
    resourceId: string, command: string, opts?: SshCommandOptions,
  ): Promise<SshCommandResult> {
    const res = this.getResourceOrThrow(resourceId)
    const key = this.connectionKey(res)
    const run = (): Promise<SshCommandResult> => this.executeCommand(res, key, command, opts)
    return opts?.autoConnect === false ? runInResourceQueue(this.backgroundCommands, resourceId, run) : run()
  }

  private async executeCommand(res: ResourceRecord, key: string, command: string, opts?: SshCommandOptions): Promise<SshCommandResult> {
    const resourceId = res.id
    const timeoutMs = opts?.timeoutMs ?? 60000
    const fullCmd = res.kind === 'ssh' && opts?.cwd ? `cd ${remotePathQuote(opts.cwd)} && ${command}` : command

    if (res.kind === 'local') {
      return new Promise((resolve) => {
        const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
        const shellArgs = process.platform === 'win32'
          ? ['-NoProfile', '-Command', fullCmd]
          : ['-c', fullCmd]
        execFile(shell, shellArgs, { cwd: opts?.cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code)
            : err ? 1 : 0
          const raw = [stdout, stderr].filter(Boolean).join('\n')
          resolve({
            exitCode: code,
            stdout,
            stderr,
            output: opts?.maxOutputBytes ? truncateHeadTail(raw, opts.maxOutputBytes) : raw,
          })
        })
      })
    }

    if (!res.ssh) throw new Error(`SSH config missing on resource ${resourceId}`)
    const verify = () => {
      if (this.connectionKey(this.getResourceOrThrow(resourceId)) !== key) throw new Error('SSH 连接已更改，命令未发送。')
    }
    if (opts?.autoConnect === false) verify()
    const status = await this.checkAlive(resourceId, opts)
    verify()
    if (status.state !== 'connected') {
      throw new Error(`SSH connection "${res.name}" (${resourceId}) is not connected (${status.state}). Open the 连接 (Connections) tab to authenticate once.`)
    }

    const mode = status.transportMode ?? resolveTransportMode(res.ssh)
    if (mode === 'win_relay') {
      const relay = this.getRelay(resourceId)
      if (!relay) throw new Error(`Win SSH relay unavailable for ${resourceId}`)
      const out = await relay.exec(fullCmd, timeoutMs)
      return {
        exitCode: out.exitCode,
        stdout: out.stdout,
        stderr: out.stderr,
        output: opts?.maxOutputBytes ? truncateHeadTail(out.stdout, opts.maxOutputBytes) : out.stdout,
      }
    }

    const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
    const args = buildMuxExecArgs(res.ssh, sshSocket, { command: fullCmd })
    const out = await runCommandBinary(mode, args, undefined, timeoutMs)
    const stdout = out.stdout.toString('utf8')
    const stderr = out.stderr.toString('utf8')
    const combined = [stdout, stderr].filter(Boolean).join('\n')
    return {
      exitCode: out.exitCode,
      stdout,
      stderr,
      output: opts?.maxOutputBytes ? truncateHeadTail(combined, opts.maxOutputBytes) : combined,
    }
  }

  async transfer(
    resourceId: string,
    opts: SshTransferOptions,
  ): Promise<SshTransferResult> {
    const res = this.getResourceOrThrow(resourceId)
    if (res.kind !== 'ssh' || !res.ssh) throw new Error(`Transfer requires an SSH resource (${resourceId})`)
    if (resolveTransportMode(res.ssh) === 'win_relay') return this.queueRelayTransfer(res, opts)
    const status = await this.checkAlive(resourceId)
    if (status.state !== 'connected') {
      throw new Error(`SSH connection "${res.name}" is not connected. Authenticate once in the 连接 tab.`)
    }
    const mode = status.transportMode ?? resolveTransportMode(res.ssh)

    if (opts.direction === 'upload') {
      const st = statSync(opts.localPath)
      if (st.isDirectory()) {
        const { archive, cleanup, finalize } = directoryUploadCommands(opts.remotePath)
        const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
        const args = (command: string): string[] => buildMuxExecArgs(res.ssh!, sshSocket, { command })
        let finalized = false
        try {
          const streamed = await streamTarUploadViaSsh(mode, args(`umask 077; set -C; cat > ${archive}`), opts)
          if (streamed.exitCode !== 0) throw new Error(`SSH directory upload failed: ${streamed.stderr}`)
          const extracted = await runCommandBinary(mode, args(finalize), undefined, 120_000)
          if (extracted.exitCode !== 0) throw new Error(`Remote tar validation or extract failed: ${extracted.stderr.toString('utf8')}`)
          finalized = true
          return { ok: true, bytes: streamed.bytes, method: `${mode}-tar-stream` }
        } finally {
          if (!finalized) await runCommandBinary(mode, args(cleanup), undefined, 10_000).catch(() => {})
        }
      }

      const requested = remotePathQuote(opts.remotePath)
      const probeDirectory = `if [ -d ${requested} ]; then echo AIMLAB_TARGET_DIRECTORY; else echo AIMLAB_TARGET_FILE; fi`
      const isDirectory = (output: string): boolean | undefined => {
        const marker = output.trimEnd().split(/\r?\n/).at(-1)
        if (marker === 'AIMLAB_TARGET_DIRECTORY') return true
        if (marker === 'AIMLAB_TARGET_FILE') return false
      }
      const uploadPath = (directory: boolean): string => directory
        ? posix.join(opts.remotePath, basename(opts.localPath)) : opts.remotePath

      const ssh = res.ssh
      const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
      const args = (command: string): string[] => buildMuxExecArgs(ssh, sshSocket, { command })
      const probe = await runCommandBinary(mode, args(probeDirectory), undefined, 10_000).catch(() => null)
      const shellDirectory = probe?.exitCode === 0 ? isDirectory(probe.stdout.toString('utf8')) : undefined
      const directory = shellDirectory ?? ((await runSftpBatch(
        mode, ssh, sshSocket, [`cd ${sftpQuote(opts.remotePath)}`], 10_000,
      ).catch(() => null))?.exitCode === 0)
      const destination = uploadPath(directory)
      const parent = posix.dirname(destination)
      const stagingPath = (): string => `${parent === '/' ? '' : parent}/.aimlab-upload-${randomUUID()}`
      const remoteTemp = stagingPath()
      const dest = remotePathQuote(destination)
      let staging = remotePathQuote(remoteTemp)
      const prepare = shellDirectory === undefined ? null : await runCommandBinary(
        mode, args(`mkdir -p -- "$(dirname -- ${dest})" && (umask 077; set -C; : > ${staging})`), undefined, 30_000,
      ).catch(() => null)
      const shellAvailable = prepare?.exitCode === 0
      const localSftpPath = mode === 'wsl_controlmaster' ? toWslPath(opts.localPath) : opts.localPath
      let committed = false
      try {
        const sftp = await runSftpBatch(mode, ssh, sshSocket, [`put ${sftpQuote(localSftpPath)} ${sftpQuote(remoteTemp)}`])
          .catch((error) => ({ exitCode: 1, stderr: String(error) }))
        if (sftp.exitCode !== 0) {
          if (!shellAvailable) throw new Error(`SSH file upload failed: ${sftp.stderr}`)
          // An SFTP subprocess can still be unwinding after a timeout. Its
          // partial file must never be reused by the streaming fallback.
          await runCommandBinary(mode, args(`rm -f -- ${staging}`), undefined, 10_000).catch(() => {})
          staging = remotePathQuote(stagingPath())
          const streamed = await streamFileUploadViaSsh(mode, args(`umask 077; set -C; cat > ${staging}`), opts.localPath)
          if (streamed.exitCode !== 0) throw new Error(`SSH file upload failed: ${streamed.stderr}`)
        }
        if (shellAvailable) {
          const finalize = `test "$(wc -c < ${staging})" -eq ${st.size} && test ! -d ${dest} && mv -f -- ${staging} ${dest}`
          const result = await runCommandBinary(mode, args(finalize), undefined, 30_000)
          if (result.exitCode !== 0) throw new Error(`SSH file validation or replacement failed: ${result.stderr.toString('utf8')}`)
        } else {
          // An SFTP-only server can acknowledge the complete put before the rename.
          const result = await runSftpBatch(mode, ssh, sshSocket, [`rename ${sftpQuote(remoteTemp)} ${sftpQuote(destination)}`], 30_000)
          if (result.exitCode !== 0) throw new Error(`SSH file replacement failed: ${result.stderr}`)
        }
        committed = true
        return { ok: true, bytes: st.size, method: `${mode}-${sftp.exitCode === 0 ? 'sftp' : 'stream'}` }
      } finally {
        if (!committed) {
          if (shellAvailable) await runCommandBinary(mode, args(`rm -f -- ${staging}`), undefined, 10_000).catch(() => {})
          else await runSftpBatch(mode, ssh, sshSocket, [`rm ${sftpQuote(remoteTemp)}`], 10_000).catch(() => {})
        }
      }
    }

    // Download
    const localDestination = downloadDestination(opts.localPath, opts.remotePath)
    mkdirSync(dirname(localDestination), { recursive: true })
    const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
    const makeTempPath = (): string => join(dirname(localDestination), `.aimlab-download-${randomUUID()}`)
    const tmp = makeTempPath()
    const localSftpPath = mode === 'wsl_controlmaster' ? toWslPath(tmp) : tmp
    let streamTemp: string | undefined
    try {
      const sftp = await runSftpBatch(mode, res.ssh, sshSocket, [`get ${sftpQuote(opts.remotePath)} ${sftpQuote(localSftpPath)}`]).catch(() => ({ exitCode: 1 }))
      if (sftp.exitCode === 0 && existsSync(tmp)) {
        const bytes = statSync(tmp).size
        renameSync(tmp, localDestination)
        return { ok: true, bytes, method: `${mode}-sftp` }
      }
      const args = buildMuxExecArgs(res.ssh, sshSocket, { command: `cat -- ${remotePathQuote(opts.remotePath)}` })
      streamTemp = makeTempPath()
      const result = await streamFileDownloadViaSsh(mode, args, streamTemp)
      if (result.exitCode !== 0) throw new Error(`SSH download failed: ${result.stderr}`)
      renameSync(streamTemp, localDestination)
      return { ok: true, bytes: result.bytes, method: `${mode}-stream` }
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp)
      if (streamTemp && existsSync(streamTemp)) unlinkSync(streamTemp)
    }
  }

  private async queueRelayTransfer(res: ResourceRecord, opts: SshTransferOptions): Promise<SshTransferResult> {
    const relay = this.getRelay(res.id)
    if (!relay?.isReady()) throw new Error(`SSH connection "${res.name}" is not connected. Authenticate once in the 连接 tab.`)
    const key = this.connectionKey(res)
    const isCurrent = (): boolean => {
      const current = this.db.getResource(res.id)
      return !!current && this.connectionKey(current) === key && this.getRelay(res.id) === relay && relay.isReady()
    }
    const checkConnection = (): void => {
      if (!isCurrent()) throw new Error('SSH 连接已断开或配置已更改，请重新发起文件传输。')
    }
    return runInResourceQueue(this.relayTransfers, res.id, async (): Promise<SshTransferResult> => {
      checkConnection()
      const status = await this.checkAlive(res.id, { autoConnect: false })
      if (status.state !== 'connected') throw new Error(status.error || 'SSH 连接已断开，请重新登录。')
      checkConnection()
      if (opts.direction === 'download') {
        const localDestination = downloadDestination(opts.localPath, opts.remotePath)
        const result = await relay.getFile(opts.remotePath, localDestination, 600_000, checkConnection, relayProgress(opts))
        return { ok: true, bytes: result.bytes, method: 'relay-native-stream' }
      }
      const source = statSync(opts.localPath)
      if (!source.isDirectory()) {
        const result = await relay.putFile(opts.localPath, opts.remotePath, 600_000, checkConnection,
          relayProgress(opts, source.isFile() ? source.size : undefined))
        return { ok: true, bytes: result.bytes, method: 'relay-native-stream' }
      }

      const { remoteTmp, cleanup, finalize } = directoryUploadCommands(opts.remotePath)
      const tarProc = spawn('tar', tarUploadArgs(opts), {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const tarExit = new Promise<void>((resolve, reject) => {
        let tarErr = ''
        tarProc.stderr.on('data', (chunk: Buffer) => { tarErr += chunk.toString('utf8') })
        tarProc.on('error', reject)
        tarProc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar failed (${code}): ${tarErr}`))))
      })
      // Node drains an unread child stdout on exit. Attach a bounded pipe now,
      // before the relay awaits fput, even for archives that fit in one write.
      const archive = new PassThrough({ highWaterMark: 64 * 1024 })
      let produced = 0
      tarProc.stdout.on('data', (chunk: Buffer) => { produced += chunk.byteLength })
      const ready = Promise.all([tarExit, pipeline(tarProc.stdout, archive)]).then(() => {
        checkConnection()
        return produced
      })
      let finalized = false
      try {
        const streamed = await relay.putStream(archive, remoteTmp, 600_000, ready, relayProgress(opts, undefined, true))
        checkConnection()
        const extracted = await relay.exec(finalize, 120_000)
        if (extracted.exitCode !== 0) throw new Error(`Remote tar validation or extract failed: ${extracted.stderr || extracted.stdout}`)
        checkConnection()
        finalized = true
        return { ok: true, bytes: streamed.bytes, method: 'relay-native-tar' }
      } finally {
        archive.destroy()
        if (tarProc.exitCode === null && tarProc.signalCode === null) tarProc.kill()
        await Promise.allSettled([ready, tarExit])
        if (!finalized && isCurrent()) await relay.exec(cleanup, 10_000).catch(() => {})
      }
    })
  }

  async probeResource(resourceId: string, options: ProbeOptions = {}): Promise<ProbeSnapshot> {
    const original = this.getResourceOrThrow(resourceId)
    const names = probeExecutables(original, options.executables)
    const key = this.connectionKey(original)
    const current = () => {
      const resource = this.db.getResource(resourceId)
      if (!resource || this.connectionKey(resource) !== key) {
        throw new Error('探测期间连接已更改，请重新探测。')
      }
      return resource
    }
    const run = (command: string) => {
      const timeoutMs = (current().probeTimeoutSeconds ?? 60) * 1000
      return this.exec(resourceId, command, { timeoutMs, autoConnect: false })
    }
    const save = (result: ClusterProbeResult): ProbeSnapshot => {
      const latest = current()
      const probe = { ...result, skillName: latest.clusterProbe?.skillName }
      const resource = this.db.upsertResource({ ...latest, clusterProbe: probe })
      this.emit({ type: 'resource.updated' })
      return { resource, probe }
    }

    // Publish the queue list before slow modules and Conda, even on a full probe.
    let task = this.probes.get(key)
    if (!task) {
      const basic = Promise.resolve().then(() => probeBasic(original, run)).then(save)
      task = { basic, names: new Set() }
      this.probes.set(key, task)
    }
    try {
      if (options.scope === 'basic') return await task.basic
      if (task.started && names.some((name) => !task.names.has(name))) {
        await task.full
        current()
        return this.probeResource(resourceId, options)
      }
      for (const name of names) task.names.add(name)
      task.full ??= task.basic.then(({ probe }) => {
        task.started = true
        return probeEnvironment(original, probe, [...task.names], run)
      }).then(save)
      return await task.full
    } finally {
      if (this.probes.get(key) === task && (options.scope !== 'basic' || !task.full)) this.probes.delete(key)
    }
  }

  async disconnect(resourceId: string): Promise<void> {
    const res = this.db.getResource(resourceId)
    if (!res || res.kind === 'local' || !res.ssh) return
    if (this.disconnecting.has(resourceId)) return
    this.disconnecting.add(resourceId)
    this.advanceConnectionEpoch(resourceId)
    this.reconnectBackoff.delete(resourceId)
    const relay = this.relays.get(resourceId)
    if (relay) {
      this.relays.delete(resourceId)
      relay.close()
      this.finishRelayLogin(resourceId, 'cancelled')
    }
    const mode = resolveTransportMode(res.ssh)
    this.setStatus({
      resourceId,
      state: 'disconnected',
      transportMode: mode,
      lastCheckedAt: new Date().toISOString(),
    })
    try {
      // Let any already-started key master finish before asking it to exit.
      await this.connectionChecks.get(resourceId)?.promise.catch(() => {})
      if (mode !== 'win_relay') {
        const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
        const args = buildMuxExecArgs(res.ssh, sshSocket, { control: 'exit' })
        await runCommandBinary(mode, args, undefined, 5000).catch(() => {})
      }
    } finally {
      this.disconnecting.delete(resourceId)
    }
  }

  closeAll(): void {
    for (const relay of this.relays.values()) {
      try { relay.close() } catch {}
    }
    this.relays.clear()
  }
}
