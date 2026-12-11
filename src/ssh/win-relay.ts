import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { deflateSync } from 'node:zlib'
import type { SshConfig } from '../shared/types.ts'
import { shellQuote, toWslPath } from './paths.ts'
import { RELAY_PY } from './relay-worker.ts'
import { relayFiles } from './relay-files.ts'

const INPUT_CHUNK = 3000 // ASCII bytes, plus the frame header, below the Linux 4096-byte canonical limit.
const SHELL_CHUNK = 1536
const NATIVE_RELAY_ACTIVITY_TTL_MS = 30_000
const asError = (e: unknown): Error => e instanceof Error ? e : new Error(String(e))

export interface PtyHandle {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(cb: (data: string) => void): void
  onExit(cb: (ev: { exitCode: number | null; signal?: number | null }) => void): void
}

export type PtySpawner = (
  file: string,
  args: string[],
  opts: { cols: number; rows: number; cwd?: string; env?: Record<string, string | undefined> },
) => PtyHandle

const unstyle = (s: string): string =>
  s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')

export function resolveWindowsSshExe(): string {
  const candidates = [
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    'C:\\Program Files\\OpenSSH\\ssh.exe',
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return 'ssh.exe'
}

export function buildRelaySshArgs(ssh: SshConfig, platform: NodeJS.Platform = process.platform): string[] {
  const isKey = ssh.authMode === 'key'
  const args = [
    '-tt',
    '-F', platform === 'win32' ? 'NUL' : '/dev/null',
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
    if (isKey && platform === 'win32') args.push('-o', 'IdentitiesOnly=yes')
    args.push('-i', ssh.identityFile.trim())
  }
  args.push('-l', ssh.username, '-p', String(ssh.port), ssh.host)
  return args
}

export function buildWinSshArgs(ssh: SshConfig): string[] {
  return buildRelaySshArgs(ssh, 'win32')
}

export interface WinRelayChannel {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(fn: (data: string) => void): void
  onExit(fn: (ev: { exitCode: number | null }) => void): void
}

export interface WinRelaySession {
  writeAuth(data: string): void
  resizeAuth(cols: number, rows: number): void
  confirmAuthenticated(): Promise<boolean>
  startRelay(): Promise<void>
  isReady(): boolean
  isClosed(): boolean
  check(): Promise<void>
  exec(command: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string; exitCode: number }>
  putStream(source: Readable, remotePath: string, timeoutMs?: number, beforeCommit?: Promise<void>): Promise<{ readonly bytes: number }>
  putFile(localPath: string, remotePath: string, timeoutMs?: number, beforeCommit?: () => void): Promise<{ readonly bytes: number }>
  getFile(remotePath: string, localPath: string, timeoutMs?: number, beforeCommit?: () => void): Promise<{ readonly bytes: number }>
  openShell(command?: string): Promise<WinRelayChannel>
  close(): void
  onExit(fn: (ev: { exitCode: number | null }) => void): void
}

export function openWinRelay(
  spawnPty: PtySpawner,
  ssh: SshConfig,
  onAuthOutput: (data: string) => void,
  onLost: (reason: string) => void,
  opts?: { readonly useWsl?: boolean; readonly commandOverride?: { readonly file: string; readonly args: readonly string[] } },
): WinRelaySession {
  const useWsl = Boolean(opts?.useWsl)
  const usePosixSsh = useWsl || process.platform !== 'win32'
  let sshBin = opts?.commandOverride?.file ?? 'ssh'
  if (!opts?.commandOverride && !usePosixSsh) {
    sshBin = resolveWindowsSshExe()
    if (sshBin.includes('\\') && !statSync(sshBin, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Windows OpenSSH client not found at ${sshBin}`)
    }
  }

  const nonce = randomBytes(16).toString('hex')
  const proofA = `__AML_SH_${nonce.slice(0, 8)}`
  const proofB = `${nonce.slice(8)}__`
  const proof = proofA + proofB
  const probe = `printf '\\n%s%s\\n' '${proofA}' '${proofB}'\r`
  const relayZlib = deflateSync(Buffer.from(RELAY_PY, 'utf8')).toString('base64')
  const pyCmd = 'import base64,zlib,sys;exec(zlib.decompress(base64.b64decode("".join(sys.argv[2:]))))'
  const bootstrap = `p=$(command -v python3 || command -v python) && exec "$p" -u -c ${shellQuote(pyCmd)}`

  const term = spawnPty(
    sshBin,
    opts?.commandOverride ? [...opts.commandOverride.args] : buildRelaySshArgs(
      useWsl && ssh.identityFile ? { ...ssh, identityFile: toWslPath(ssh.identityFile.trim()) } : ssh,
      useWsl ? 'linux' : process.platform,
    ),
    { cols: 120, rows: 30 },
  )
  let phase: 'prompt' | 'authenticated' | 'starting' | 'ready' | 'closed' = 'prompt'
  let authTail = ''
  let preReadyTail = ''
  let probeSent = false
  let handoffResolve: ((ok: boolean) => void) | null = null
  let handoffPromise: Promise<boolean> | undefined
  let relayWait: { resolve: () => void; reject: (err: Error) => void } | null = null
  let relayCfg: { nonce: string; prefix: string; exitMarker: string; seq: number; tail: string } | null = null
  const pendingPings = new Map<string, { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  let inFlightPing: Promise<void> | null = null
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null
  let consecutiveKeepaliveFailures = 0
  let lastReply = 0
  let serial = 0
  const exitCallbacks = new Set<(ev: { exitCode: number | null }) => void>()

  const channels = new Map<number, {
    onOpened: () => void
    onData?: (data: string) => void
    finish: (exitCode: number | null, error?: Error) => void
    stopTimer: () => void
    decoder: StringDecoder
  }>()

  let sendSeq = 0
  const sendFrame = (msg: unknown[]): void => {
    if (phase !== 'ready') throw new Error('Win SSH relay not ready')
    const ascii = Buffer.from(JSON.stringify(msg), 'utf8').toString('base64')
    if (ascii.length > 1_048_576) throw new Error('SSH relay message exceeds 1 MiB encoded limit')
    try {
      for (let i = 0; i < ascii.length; i += INPUT_CHUNK) {
        const chunk = ascii.slice(i, i + INPUT_CHUNK)
        term.write(`${++sendSeq}:${i + INPUT_CHUNK < ascii.length ? '+' : '.'}:${chunk.length}:${chunk}\n`)
      }
    } catch (err) {
      failAll(`ssh_relay_write_failed: ${asError(err).message}`)
      throw err
    }
  }

  const sendBestEffort = (msg: unknown[]): void => { try { sendFrame(msg) } catch {} }

  const failAll = (reason: string): void => {
    if (phase === 'closed') return
    phase = 'closed'
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer)
      keepaliveTimer = null
    }
    inFlightPing = null
    handoffResolve?.(false)
    handoffResolve = null
    relayWait?.reject(new Error(reason))
    relayWait = null
    for (const p of pendingPings.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    pendingPings.clear()
    const error = new Error(reason)
    files.failAll(error)
    for (const ch of channels.values()) ch.finish(null, error)
    channels.clear()
    onLost(reason)
    try { term.kill() } catch {}
  }

  const dispatch = (msg: unknown[]): void => {
    const [type, id, val] = msg
    const channelId = Number(id)
    if (type === 'pong') {
      const pending = pendingPings.get(String(id))
      if (pending) {
        pendingPings.delete(String(id))
        clearTimeout(pending.timer)
        pending.resolve()
      }
      return
    }
    if (files.dispatch(msg)) return
    const ch = channels.get(channelId)
    if (!ch) return
    if (type === 'opened') {
      ch.stopTimer()
      ch.onOpened()
    } else if (type === 'data' && typeof val === 'string') {
      ch.onData?.(ch.decoder.write(Buffer.from(val, 'base64')))
    } else if (type === 'exit') {
      ch.finish(typeof val === 'number' ? val : null)
    } else if (type === 'error') {
      ch.finish(null, new Error(String(val)))
    }
  }

  const processRelayData = (raw: string): void => {
    if (!relayCfg) return
    if (phase === 'starting') {
      preReadyTail = (preReadyTail + unstyle(raw)).slice(-400)
    }
    let buf = unstyle(relayCfg.tail + raw)
    for (;;) {
      const start = buf.indexOf(relayCfg.prefix)
      const exitAt = buf.indexOf(relayCfg.exitMarker)
      if (exitAt >= 0 && (start < 0 || exitAt < start)) {
        const hint = preReadyTail.replaceAll(relayCfg.exitMarker, '').replace(/\s+/g, ' ').trim().slice(-220)
        failAll(hint ? `ssh_relay_exited: ${hint}` : 'ssh_relay_exited')
        return
      }
      if (start < 0) {
        relayCfg.tail = buf.slice(-Math.max(relayCfg.exitMarker.length, relayCfg.prefix.length))
        return
      }
      const payloadAt = start + relayCfg.prefix.length
      const endAt = buf.indexOf(':__AML_E__', payloadAt)
      if (endAt < 0) {
        if (exitAt >= 0 || buf.length - start > 65_536) failAll('ssh_relay_incomplete_frame')
        else relayCfg.tail = buf.slice(start)
        return
      }
      let parsed: [number, ...unknown[]]
      try {
        parsed = JSON.parse(buf.slice(payloadAt, endAt).replace(/[\r\n]/g, '')) as [number, ...unknown[]]
        if (!Array.isArray(parsed) || !Number.isSafeInteger(parsed[0])) throw new Error('invalid frame')
      } catch {
        failAll('ssh_relay_invalid_frame')
        return
      }
      buf = buf.slice(endAt + ':__AML_E__'.length)
      const [seq, ...rest] = parsed
      if (seq <= relayCfg.seq) continue
      if (seq !== relayCfg.seq + 1) {
        failAll('ssh_relay_missing_frame')
        return
      }
      relayCfg.seq = seq
      lastReply = performance.now()
      consecutiveKeepaliveFailures = 0
      if (phase === 'starting' && rest[0] === 'ready' && rest[1] === relayCfg.nonce) {
        phase = 'ready'
        if (!keepaliveTimer) {
          keepaliveTimer = setInterval(() => {
            if (phase !== 'ready' || inFlightPing || performance.now() - lastReply < 45_000) return
            void sessionApi.check().then(
              () => { consecutiveKeepaliveFailures = 0 },
              () => {
                consecutiveKeepaliveFailures += 1
                if (consecutiveKeepaliveFailures >= 2) {
                  failAll('ssh_keepalive_timeout')
                }
              },
            )
          }, 45_000)
          keepaliveTimer.unref?.()
        }
        relayWait?.resolve()
        relayWait = null
      } else {
        dispatch(rest)
      }
    }
  }

  const files = relayFiles(() => ensureRelay(), () => ++serial, sendFrame, sendBestEffort)

  term.onData((data) => {
    if (phase === 'closed') return
    if (phase === 'prompt') {
      onAuthOutput(data)
      authTail = (authTail + data).slice(-8192)
      if (probeSent && unstyle(authTail).replace(/[\r\n]/g, '').includes(proof)) {
        phase = 'authenticated'
        authTail = ''
        handoffResolve?.(true)
        handoffResolve = null
      }
      return
    }
    if (relayCfg) processRelayData(data)
  })

  term.onExit((ev) => {
    failAll('ssh_connection_closed')
    for (const cb of exitCallbacks) cb({ exitCode: ev.exitCode })
    exitCallbacks.clear()
  })

  const ensureRelay = async (): Promise<void> => {
    if (phase === 'ready') return
    if (phase === 'prompt' || phase === 'closed') throw new Error('SSH authentication required')
    if (relayWait) {
      return new Promise((resolve, reject) => {
        const prev = relayWait!
        relayWait = {
          resolve: () => { prev.resolve(); resolve() },
          reject: (e) => { prev.reject(e); reject(e) },
        }
      })
    }
    const rNonce = randomBytes(16).toString('hex')
    const exitA = `__AML_E_${rNonce.slice(0, 8)}`
    const exitB = `${rNonce.slice(8)}__`
    preReadyTail = ''
    relayCfg = {
      nonce: rNonce,
      prefix: `__AML_R_${rNonce}__:`,
      exitMarker: exitA + exitB,
      seq: 0,
      tail: '',
    }
    phase = 'starting'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => failAll('Timed out starting remote SSH relay'), 15_000)
      relayWait = {
        resolve: () => { clearTimeout(timer); resolve() },
        reject: (err) => { clearTimeout(timer); reject(err) },
      }
      try {
        term.resize(500, 30)
        // POSIX shell line continuations preserve a single command but each
        // physical line fits the canonical input buffer of every upstream PTY.
        const workerArgs = relayZlib.match(/.{1,3000}/g)!.map(shellQuote)
        const lines = [
          `/bin/sh -c ${shellQuote(bootstrap + ' "$@"')} aimlab-relay ${rNonce}`,
          ...workerArgs,
        ]
        lines[lines.length - 1] += `; printf '\\n%s%s\\n' '${exitA}' '${exitB}'`
        for (let i = 0; i < lines.length; i += 1) {
          term.write(lines[i] + (i + 1 < lines.length ? ' \\\r' : '\r'))
        }
      } catch (err) {
        failAll(asError(err).message)
      }
    })
  }

  const openChannel = async (ptyMode: boolean, command?: string, timeoutMs = 15_000): Promise<WinRelayChannel & {
    onExit(fn: (ev: { exitCode: number | null; error?: Error }) => void): void
  }> => {
    await ensureRelay()
    const id = ++serial
    return new Promise((resolve, reject) => {
      let queued = ''
      let dataCb: ((data: string) => void) | undefined
      let exitCb: ((ev: { exitCode: number | null; error?: Error }) => void) | undefined
      let end: { exitCode: number | null; error?: Error } | undefined
      const decoder = new StringDecoder('utf8')
      const onData = (text: string): void => {
        if (dataCb) dataCb(text)
        else queued += text
      }
      const finish = (exitCode: number | null, error?: Error): void => {
        if (end) return
        end = { exitCode, error }
        clearTimeout(timer)
        channels.delete(id)
        const tail = decoder.end()
        if (tail) onData(tail)
        reject(error ?? new Error('SSH relay channel ended before opening'))
        exitCb?.(end)
      }
      const timer = setTimeout(() => {
        finish(null, new Error(`SSH relay channel open timed out after ${timeoutMs}ms`))
        sendBestEffort(['close', id])
      }, timeoutMs)
      const handle = {
        write: (data: string) => {
          if (end) return
          const buf = Buffer.from(data, 'utf8')
          for (let i = 0; i < buf.length; i += SHELL_CHUNK) {
            sendBestEffort(['write', id, buf.subarray(i, i + SHELL_CHUNK).toString('base64')])
          }
        },
        resize: (cols: number, rows: number) => { if (!end) sendBestEffort(['resize', id, cols, rows]) },
        kill: () => {
          if (end) return
          finish(null)
          sendBestEffort(['close', id])
        },
        onData: (fn: (data: string) => void) => {
          dataCb = fn
          if (queued) {
            const pending = queued
            queued = ''
            fn(pending)
          }
        },
        onExit: (fn: (ev: { exitCode: number | null; error?: Error }) => void) => {
          if (end) fn(end)
          else exitCb = fn
        },
      }
      channels.set(id, { onOpened: () => resolve(handle), onData, finish, stopTimer: () => clearTimeout(timer), decoder })
      try { sendFrame(ptyMode ? ['open', id, 120, 30, command ?? null] : ['exec', id, command ?? '']) }
      catch (err) { finish(null, asError(err)) }
    })
  }

  const sessionApi: WinRelaySession = {
    writeAuth: (data) => {
      if (phase === 'prompt') term.write(data)
    },
    resizeAuth: (cols, rows) => {
      if (phase === 'prompt') term.resize(cols, rows)
    },
    isReady: () => phase === 'ready',
    isClosed: () => phase === 'closed',
    startRelay: () => ensureRelay(),
    async confirmAuthenticated() {
      if (phase === 'closed') return false
      if (phase !== 'prompt') return true
      if (handoffPromise) return handoffPromise
      authTail = ''
      probeSent = true
      handoffPromise = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          handoffResolve = null
          probeSent = false
          resolve(false)
        }, 4500)
        handoffResolve = (ok) => {
          clearTimeout(timer)
          resolve(ok)
        }
        try { term.write(probe) } catch (err) { failAll(asError(err).message) }
      }).finally(() => { handoffPromise = undefined })
      return handoffPromise
    },
    async check() {
      if (phase === 'closed' || phase === 'prompt') throw new Error('Not authenticated')
      if (phase !== 'ready') return
      if (inFlightPing) return inFlightPing
      if (!usePosixSsh && performance.now() - lastReply < NATIVE_RELAY_ACTIVITY_TTL_MS) return
      const id = randomUUID()
      inFlightPing = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingPings.delete(id)
          reject(new Error('SSH relay ping timeout'))
        }, 12_000)
        pendingPings.set(id, { resolve, reject, timer })
        try {
          sendFrame(['ping', id])
        } catch (err) {
          clearTimeout(timer)
          pendingPings.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }).finally(() => {
        inFlightPing = null
      })
      return inFlightPing
    },
    async exec(command, timeoutMs = 60000) {
      const start = performance.now()
      const ch = await openChannel(false, command, Math.min(timeoutMs, 15_000))
      return new Promise((resolve, reject) => {
        let out = ''
        const timer = setTimeout(() => {
          reject(new Error(`Remote command timed out after ${timeoutMs}ms`))
          ch.kill()
        }, Math.max(0, timeoutMs - (performance.now() - start)))
        ch.onData((d) => { out += d })
        ch.onExit((ev: { exitCode: number | null; error?: Error }) => {
          clearTimeout(timer)
          if (ev.exitCode === null) reject(ev.error ?? new Error('Remote command exit not received'))
          else resolve({ stdout: out, stderr: '', exitCode: ev.exitCode })
        })
      })
    },
    putStream: files.putStream,
    putFile: (localPath, remotePath, timeoutMs, beforeCommit) => files.putStream(
      createReadStream(localPath), remotePath, timeoutMs, undefined, { sourceName: basename(localPath), check: beforeCommit },
    ),
    getFile: files.getFile,
    openShell: (command) => openChannel(true, command),
    close: () => failAll('ssh_disconnected_by_user'),
    onExit: (fn) => {
      if (phase === 'closed') fn({ exitCode: null })
      else exitCallbacks.add(fn)
    },
  }
  return sessionApi
}
