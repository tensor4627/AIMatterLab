import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  AimlabEvent,
  ClusterProbeResult,
  ResourceRecord,
  ResourceStatusSnapshot,
  SchedulerKind,
  SshConfig,
  SshTransportMode,
} from '../shared/types.ts'
import type { StateDatabase } from '../storage/db.ts'
import { openWinRelay, type PtySpawner, type WinRelaySession } from './win-relay.ts'

export const shellQuote = (v: string): string => "'" + v.replaceAll("'", "'\\''") + "'"

export const remotePathQuote = (path: string): string => path === '~'
  ? '"$HOME"'
  : path.startsWith('~/') ? '"$HOME"' + shellQuote(path.slice(1)) : shellQuote(path)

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
  hasWsl: boolean = detectWslAvailable(),
): SshTransportMode {
  if (ssh.bastionMenu) return 'win_relay'
  if (platform !== 'win32') return 'controlmaster'
  if (ssh.preferWslControlMaster !== false && hasWsl) return 'wsl_controlmaster'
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

export function buildControlMasterArgs(ssh: SshConfig, socketPath: string): string[] {
  const isKey = ssh.authMode === 'key'
  const args = [
    '-M',
    '-S', socketPath,
    '-o', 'ControlMaster=yes',
    '-o', 'ControlPersist=yes',
    '-o', `StrictHostKeyChecking=${isKey ? 'yes' : 'ask'}`,
    '-o', `BatchMode=${isKey ? 'yes' : 'no'}`,
    '-o', 'ConnectionAttempts=1',
    '-o', 'ConnectTimeout=15',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ]
  if (!isKey) {
    args.push('-o', 'PreferredAuthentications=keyboard-interactive,password,publickey')
  }
  if (ssh.proxyJump?.trim()) {
    args.push('-J', ssh.proxyJump.trim())
  }
  if (ssh.identityFile?.trim()) {
    args.push('-i', ssh.identityFile.trim())
  }
  args.push('-l', ssh.username, '-p', String(ssh.port), ssh.host)
  return args
}

export function buildMuxExecArgs(
  ssh: SshConfig,
  socketPath: string,
  opts?: { readonly control?: 'check' | 'exit'; readonly tty?: boolean; readonly command?: string },
): string[] {
  const args = [
    '-o', 'ProxyCommand=/bin/false',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPersist=no',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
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

export function toWslPath(localPath: string): string {
  const m = localPath.match(/^([a-zA-Z]):[\\/](.*)$/)
  if (!m) return localPath
  return `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}`
}

export function buildSftpArgs(ssh: SshConfig, socketPath: string): string[] {
  return [
    '-o', 'ProxyCommand=/bin/false',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPersist=no',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `ControlPath=${socketPath}`,
    '-P', String(ssh.port),
    '-b', '-',
    `${ssh.username}@${ssh.host}`,
  ]
}

const sftpQuote = (p: string): string => '"' + p.replaceAll('"', '\\"') + '"'

function runSftpBatch(
  mode: SshTransportMode,
  ssh: SshConfig,
  socketPath: string,
  batchLines: readonly string[],
  timeoutMs = 600_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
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
    child.stdin.end(batchLines.join('\n') + '\n')
  })
}

function streamFileUploadViaSsh(
  mode: SshTransportMode,
  sshArgs: string[],
  localPath: string,
  timeoutMs = 600_000,
): Promise<{ stderr: string; exitCode: number }> {
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'ssh'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'ssh', ...sshArgs] : sshArgs
  return new Promise((resolve, reject) => {
    const child = spawn(bin, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      reject(new Error(`SSH stream upload timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ stderr: err, exitCode: code ?? 1 }) })
    const rs = createReadStream(localPath)
    rs.on('error', (e) => { clearTimeout(timer); try { child.kill() } catch {}; reject(e) })
    rs.pipe(child.stdin)
  })
}

function streamFileDownloadViaSsh(
  mode: SshTransportMode,
  sshArgs: string[],
  localPath: string,
  timeoutMs = 600_000,
): Promise<{ bytes: number; stderr: string; exitCode: number }> {
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'ssh'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'ssh', ...sshArgs] : sshArgs
  return new Promise((resolve, reject) => {
    const child = spawn(bin, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let err = ''
    let bytes = 0
    const ws = createWriteStream(localPath)
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      ws.destroy()
      reject(new Error(`SSH stream download timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', (c: Buffer) => { bytes += c.byteLength })
    child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); ws.destroy(); reject(e) })
    ws.on('error', (e) => { clearTimeout(timer); try { child.kill() } catch {}; reject(e) })
    child.stdin.end()
    child.stdout.pipe(ws)
    child.on('close', (code) => {
      ws.end(() => {
        clearTimeout(timer)
        resolve({ bytes, stderr: err, exitCode: code ?? 1 })
      })
    })
  })
}

function streamTarUploadViaSsh(
  mode: SshTransportMode,
  sshArgs: string[],
  localDir: string,
  timeoutMs = 600_000,
): Promise<{ bytes: number; stderr: string; exitCode: number }> {
  const bin = mode === 'wsl_controlmaster' ? 'wsl.exe' : 'ssh'
  const fullArgs = mode === 'wsl_controlmaster' ? ['--', 'ssh', ...sshArgs] : sshArgs
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-czf', '-', '-C', localDir, '.'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const child = spawn(bin, fullArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let bytes = 0
    let err = ''
    const timer = setTimeout(() => {
      try { tar.kill() } catch {}
      try { child.kill() } catch {}
      reject(new Error(`SSH tar stream timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    tar.stdout.on('data', (c: Buffer) => { bytes += c.byteLength })
    tar.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
    child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
    tar.on('error', (e) => { clearTimeout(timer); try { child.kill() } catch {}; reject(e) })
    child.on('error', (e) => { clearTimeout(timer); try { tar.kill() } catch {}; reject(e) })
    tar.stdout.pipe(child.stdin)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ bytes, stderr: err, exitCode: code ?? 1 })
    })
  })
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
    if (stdinData !== undefined) {
      child.stdin.end(stdinData)
    } else {
      child.stdin.end()
    }
  })
}

export const CLUSTER_PROBE_COMMAND = [
  'echo "===HOST==="; hostname 2>/dev/null || uname -n',
  'echo "===SCHED==="',
  'if command -v sbatch >/dev/null 2>&1; then echo "slurm"',
  'elif command -v bsub >/dev/null 2>&1; then echo "lsf"',
  'else echo "direct"; fi',
  'echo "===QUEUES==="',
  'if command -v sbatch >/dev/null 2>&1; then sinfo -h -o "%P|%a|%D|%G|%l" 2>/dev/null | head -n 40 || true',
  'elif command -v bsub >/dev/null 2>&1; then bqueues -w 2>/dev/null | head -n 40 || true',
  'fi',
  'echo "===GPU==="; (command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L | head -n 8) || true',
  'echo "===ENV==="',
  'which gpumd nep lmp lmp_mpi vasp_std python3 mpirun conda mamba 2>/dev/null || true',
  'conda env list 2>/dev/null | head -n 15 || true',
  'module -t avail 2>&1 | head -n 25 || true',
].join('\n')

export function parseClusterProbeOutput(stdout: string): ClusterProbeResult {
  let section = ''
  const hostLines: string[] = []
  const schedLines: string[] = []
  const queueLines: string[] = []
  const gpuLines: string[] = []
  const envLines: string[] = []

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line === '===HOST===') { section = 'host'; continue }
    if (line === '===SCHED===') { section = 'sched'; continue }
    if (line === '===QUEUES===') { section = 'queues'; continue }
    if (line === '===GPU===') { section = 'gpu'; continue }
    if (line === '===ENV===') { section = 'env'; continue }
    const trimmed = line.trim()
    if (!trimmed) continue
    if (section === 'host') hostLines.push(trimmed)
    else if (section === 'sched') schedLines.push(trimmed)
    else if (section === 'queues') queueLines.push(trimmed)
    else if (section === 'gpu') gpuLines.push(trimmed)
    else if (section === 'env') envLines.push(trimmed)
  }

  const schedRaw = (schedLines[0] || '').toLowerCase()
  const scheduler: SchedulerKind = schedRaw === 'slurm' ? 'slurm' : schedRaw === 'lsf' ? 'lsf' : 'direct'

  const queuesSet = new Set<string>()
  if (scheduler === 'slurm') {
    for (const line of queueLines) {
      const part = (line.split('|')[0] || '').replace(/\*+$/, '').trim()
      if (part) queuesSet.add(part)
    }
  } else if (scheduler === 'lsf') {
    for (const line of queueLines) {
      const col = (line.split(/\s+/)[0] || '').trim()
      if (!col || col.toUpperCase() === 'QUEUE_NAME') continue
      queuesSet.add(col)
    }
  }

  return {
    probedAt: new Date().toISOString(),
    ...(hostLines[0] ? { hostname: hostLines[0] } : {}),
    scheduler,
    queues: [...queuesSet],
    queuesRaw: queueLines.join('\n'),
    ...(gpuLines.length > 0 ? { gpuSummary: gpuLines.join('\n') } : {}),
    ...(envLines.length > 0 ? { envSummary: envLines.join('\n') } : {}),
  }
}

export class SshManager {
  readonly db: StateDatabase
  private readonly emit: (ev: AimlabEvent) => void
  private readonly statuses = new Map<string, ResourceStatusSnapshot>()
  private readonly relays = new Map<string, WinRelaySession>()

  constructor(db: StateDatabase, emit: (ev: AimlabEvent) => void) {
    this.db = db
    this.emit = emit
  }

  private setStatus(snapshot: ResourceStatusSnapshot): ResourceStatusSnapshot {
    this.statuses.set(snapshot.resourceId, snapshot)
    this.emit({ type: 'ssh.status', status: snapshot })
    return snapshot
  }

  getResourceOrThrow(resourceId: string): ResourceRecord {
    const rec = this.db.getResource(resourceId)
    if (!rec) throw new Error(`Resource not found: ${resourceId}`)
    return rec
  }

  getStatus(resourceId: string): ResourceStatusSnapshot {
    const res = this.db.getResource(resourceId)
    if (!res || res.kind === 'local') {
      return { resourceId, state: 'connected', lastCheckedAt: new Date().toISOString() }
    }
    return this.statuses.get(resourceId) ?? {
      resourceId,
      state: 'disconnected',
      transportMode: res.ssh ? resolveTransportMode(res.ssh) : undefined,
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
    this.relays.get(resourceId)?.close()
    const session = openWinRelay(spawnPty, res.ssh, onAuthOutput, (reason) => {
      if (this.relays.get(resourceId) === session) {
        this.relays.delete(resourceId)
        this.setStatus({
          resourceId,
          state: 'disconnected',
          transportMode: 'win_relay',
          lastCheckedAt: new Date().toISOString(),
          error: reason === 'ssh_disconnected_by_user' ? undefined : reason,
        })
      }
    }, relayOpts)
    this.relays.set(resourceId, session)
    if (session.isClosed()) {
      this.relays.delete(resourceId)
      this.setStatus({ resourceId, state: 'disconnected', transportMode: 'win_relay' })
    } else {
      this.markAuthenticating(resourceId, 'win_relay')
    }
    return session
  }

  markAuthenticated(resourceId: string, mode: SshTransportMode): void {
    this.setStatus({
      resourceId,
      state: 'connected',
      transportMode: mode,
      lastCheckedAt: new Date().toISOString(),
    })
  }

  markAuthenticating(resourceId: string, mode: SshTransportMode): void {
    this.setStatus({
      resourceId,
      state: 'authenticating',
      transportMode: mode,
    })
  }

  async checkAlive(resourceId: string): Promise<ResourceStatusSnapshot> {
    const res = this.getResourceOrThrow(resourceId)
    if (res.kind === 'local' || !res.ssh) {
      return { resourceId, state: 'connected', lastCheckedAt: new Date().toISOString() }
    }
    const mode = resolveTransportMode(res.ssh)
    const now = new Date().toISOString()

    if (mode === 'win_relay') {
      const relay = this.getRelay(resourceId)
      if (!relay) {
        const prior = this.getStatus(resourceId)
        return this.setStatus({ resourceId, state: 'disconnected', transportMode: mode, lastCheckedAt: now, error: prior.error })
      }
      // A live login terminal is not a disconnected resource. Keep the handoff
      // button available while the user authenticates or the relay starts.
      if (!relay.isReady()) {
        return this.setStatus({ resourceId, state: 'authenticating', transportMode: mode, lastCheckedAt: now })
      }
      try {
        await relay.check()
        if (this.getRelay(resourceId) !== relay) return this.getStatus(resourceId)
        return this.setStatus({ resourceId, state: 'connected', transportMode: mode, lastCheckedAt: now })
      } catch (err) {
        if (this.getRelay(resourceId) !== relay) return this.getStatus(resourceId)
        return this.setStatus({
          resourceId,
          state: 'disconnected',
          transportMode: mode,
          lastCheckedAt: now,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
    const args = buildMuxExecArgs(res.ssh, sshSocket, { control: 'check' })
    const result = await runCommandBinary(mode, args, undefined, 8000).catch(() => ({ exitCode: 1 }))
    if (result.exitCode === 0) {
      return this.setStatus({ resourceId, state: 'connected', transportMode: mode, lastCheckedAt: now })
    }
    // Auto-connect if key auth is configured
    if (res.ssh.authMode === 'key') {
      const connectArgs = ['-f', '-N', ...buildControlMasterArgs(res.ssh, sshSocket)]
      const connRes = await runCommandBinary(mode, connectArgs, undefined, 20000).catch((e) => ({
        exitCode: 1,
        stderr: Buffer.from(String(e)),
      }))
      if (connRes.exitCode === 0) {
        return this.setStatus({ resourceId, state: 'connected', transportMode: mode, lastCheckedAt: now })
      }
      return this.setStatus({
        resourceId,
        state: 'error',
        transportMode: mode,
        lastCheckedAt: now,
        error: connRes.stderr.toString('utf8').trim() || 'Key authentication failed',
      })
    }
    return this.setStatus({ resourceId, state: 'disconnected', transportMode: mode, lastCheckedAt: now })
  }

  async exec(
    resourceId: string,
    command: string,
    opts?: { readonly cwd?: string; readonly timeoutMs?: number; readonly maxOutputBytes?: number },
  ): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly output: string }> {
    const res = this.getResourceOrThrow(resourceId)
    const timeoutMs = opts?.timeoutMs ?? 60000
    const fullCmd = opts?.cwd ? `cd ${res.kind === 'ssh' ? remotePathQuote(opts.cwd) : shellQuote(opts.cwd)} && ${command}` : command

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
    const status = await this.checkAlive(resourceId)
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
    opts: { readonly direction: 'upload' | 'download'; readonly localPath: string; readonly remotePath: string },
  ): Promise<{ readonly ok: true; readonly bytes?: number; readonly method: string }> {
    const res = this.getResourceOrThrow(resourceId)
    if (res.kind !== 'ssh' || !res.ssh) throw new Error(`Transfer requires an SSH resource (${resourceId})`)
    const status = await this.checkAlive(resourceId)
    if (status.state !== 'connected') {
      throw new Error(`SSH connection "${res.name}" is not connected. Authenticate once in the 连接 tab.`)
    }
    const mode = status.transportMode ?? resolveTransportMode(res.ssh)

    if (opts.direction === 'upload') {
      const st = statSync(opts.localPath)
      if (st.isDirectory()) {
        if (mode === 'win_relay') {
          const relay = this.getRelay(resourceId)
          if (!relay) throw new Error(`Win SSH relay unavailable for ${resourceId}`)
          const remoteTmp = `/tmp/.aml-up-${randomUUID()}.tar.gz`
          const tarProc = spawn('tar', ['-czf', '-', '-C', opts.localPath, '.'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          })
          const tarExit = new Promise<void>((resolve, reject) => {
            let tarErr = ''
            tarProc.stderr.on('data', (c: Buffer) => { tarErr += c.toString('utf8') })
            tarProc.on('error', reject)
            tarProc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar failed (${code}): ${tarErr}`))))
          })
          const archive = shellQuote(remoteTmp)
          const dest = remotePathQuote(opts.remotePath)
          try {
            const streamed = await relay.putStream(tarProc.stdout, remoteTmp, 600_000, tarExit)
            const cmd = `gzip -t ${archive} && tar -tzf ${archive} >/dev/null && mkdir -p -- ${dest} && tar -xzf ${archive} -C ${dest}`
            const r = await relay.exec(cmd, 120_000)
            if (r.exitCode !== 0) throw new Error(`Remote tar validation or extract failed: ${r.stderr || r.stdout}`)
            return { ok: true, bytes: streamed.bytes, method: 'relay-native-tar' }
          } finally {
            if (tarProc.exitCode === null && tarProc.signalCode === null) {
              try { tarProc.kill() } catch {}
            }
            await tarExit.catch(() => {})
            // A lost fend ACK can be ambiguous; clean the unique archive path even then.
            if (!relay.isClosed()) await relay.exec(`rm -f -- ${archive}`, 10_000).catch(() => {})
          }
        }
        const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
        const remoteCmd = `mkdir -p -- ${remotePathQuote(opts.remotePath)} && tar xzf - -C ${remotePathQuote(opts.remotePath)}`
        const args = buildMuxExecArgs(res.ssh, sshSocket, { command: remoteCmd })
        const r = await streamTarUploadViaSsh(mode, args, opts.localPath, 600_000)
        if (r.exitCode !== 0) throw new Error(`SSH directory upload failed: ${r.stderr}`)
        return { ok: true, bytes: r.bytes, method: `${mode}-tar-stream` }
      }

      if (mode === 'win_relay') {
        const relay = this.getRelay(resourceId)
        if (!relay) throw new Error(`Win SSH relay unavailable for ${resourceId}`)
        const up = await relay.putFile(opts.localPath, opts.remotePath, 600_000)
        return { ok: true, bytes: up.bytes, method: 'relay-native-stream' }
      }
      const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
      const mkdirArgs = buildMuxExecArgs(res.ssh, sshSocket, { command: `mkdir -p -- "$(dirname -- ${remotePathQuote(opts.remotePath)})"` })
      await runCommandBinary(mode, mkdirArgs, undefined, 30_000)
      const localSftpPath = mode === 'wsl_controlmaster' ? toWslPath(opts.localPath) : opts.localPath
      const sftpRes = await runSftpBatch(mode, res.ssh, sshSocket, [`put ${sftpQuote(localSftpPath)} ${sftpQuote(opts.remotePath)}`]).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }))
      if (sftpRes.exitCode === 0) {
        return { ok: true, bytes: st.size, method: `${mode}-sftp` }
      }
      const remoteCmd = `mkdir -p -- "$(dirname -- ${remotePathQuote(opts.remotePath)})" && cat > ${remotePathQuote(opts.remotePath)}`
      const args = buildMuxExecArgs(res.ssh, sshSocket, { command: remoteCmd })
      const r = await streamFileUploadViaSsh(mode, args, opts.localPath, 600_000)
      if (r.exitCode !== 0) throw new Error(`SSH file upload failed: ${r.stderr}`)
      return { ok: true, bytes: st.size, method: `${mode}-stream` }
    }

    // Download
    mkdirSync(dirname(opts.localPath), { recursive: true })
    if (mode === 'win_relay') {
      const relay = this.getRelay(resourceId)
      if (!relay) throw new Error(`Win SSH relay unavailable for ${resourceId}`)
      const dl = await relay.getFile(opts.remotePath, opts.localPath, 600_000)
      return { ok: true, bytes: dl.bytes, method: 'relay-native-stream' }
    }
    const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
    const localSftpPath = mode === 'wsl_controlmaster' ? toWslPath(opts.localPath) : opts.localPath
    const sftpRes = await runSftpBatch(mode, res.ssh, sshSocket, [`get ${sftpQuote(opts.remotePath)} ${sftpQuote(localSftpPath)}`]).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }))
    if (sftpRes.exitCode === 0 && existsSync(opts.localPath)) {
      return { ok: true, bytes: statSync(opts.localPath).size, method: `${mode}-sftp` }
    }
    const args = buildMuxExecArgs(res.ssh, sshSocket, { command: `cat -- ${remotePathQuote(opts.remotePath)}` })
    const r = await streamFileDownloadViaSsh(mode, args, opts.localPath, 600_000)
    if (r.exitCode !== 0) throw new Error(`SSH download failed: ${r.stderr}`)
    return { ok: true, bytes: r.bytes, method: `${mode}-stream` }
  }

  async probeResource(resourceId: string): Promise<{ readonly resource: ResourceRecord; readonly probe: ClusterProbeResult }> {
    const res = this.getResourceOrThrow(resourceId)
    const out = await this.exec(resourceId, CLUSTER_PROBE_COMMAND, { timeoutMs: 20_000 })
    if (out.exitCode !== 0 || !out.stdout.includes('===SCHED===')) {
      const detail = (out.output || out.stderr || out.stdout || '').trim()
      if (/exec request failed|username\/server\/account/i.test(detail)) {
        throw new Error(
          `远程命令执行被堡垒机/网关拒绝 (exitCode=${out.exitCode}: ${detail})。请按任一方式处理后重试：` +
          `① 在「连接 → 编辑」勾选「堡垒机菜单模式」，重新登录后先选定资产再点击「确认登录（转交连接）」；` +
          `② 或将用户名改为 账号/资产IP/目标账号 直连目标节点。`,
        )
      }
      throw new Error(`集群探测命令执行失败 (exitCode=${out.exitCode})${detail ? `: ${detail}` : '，未收到 ===SCHED=== 输出'}`)
    }
    const parsed = parseClusterProbeOutput(out.stdout)
    const probe: ClusterProbeResult = {
      ...parsed,
      ...(res.clusterProbe?.skillName ? { skillName: res.clusterProbe.skillName } : {}),
    }
    const updated = this.db.upsertResource({
      ...res,
      scheduler: probe.scheduler,
      clusterProbe: probe,
    })
    this.emit({ type: 'resource.updated' })
    return { resource: updated, probe }
  }

  async disconnect(resourceId: string): Promise<void> {
    const res = this.db.getResource(resourceId)
    if (!res || res.kind === 'local' || !res.ssh) return
    const relay = this.relays.get(resourceId)
    if (relay) {
      this.relays.delete(resourceId)
      relay.close()
    }
    const mode = resolveTransportMode(res.ssh)
    if (mode !== 'win_relay') {
      const { sshSocket } = getControlSocketPath(this.db.dataDir, resourceId, mode)
      const args = buildMuxExecArgs(res.ssh, sshSocket, { control: 'exit' })
      await runCommandBinary(mode, args, undefined, 5000).catch(() => {})
    }
    this.setStatus({
      resourceId,
      state: 'disconnected',
      transportMode: mode,
      lastCheckedAt: new Date().toISOString(),
    })
  }

  closeAll(): void {
    for (const relay of this.relays.values()) {
      try { relay.close() } catch {}
    }
    this.relays.clear()
  }
}
