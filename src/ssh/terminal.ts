import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { AimlabEvent, ResourceStatusSnapshot } from '../shared/types.ts'
import {
  buildControlMasterArgs,
  buildMuxExecArgs,
  detectWslAvailable,
  getControlSocketPath,
  resolveTransportMode,
  type SshManager,
} from './transport.ts'
import type { PtyHandle, PtySpawner, WinRelayChannel, WinRelaySession } from './win-relay.ts'

const require = createRequire(import.meta.url)

function tryLoadNodePty(): ((file: string, args: string[], opts: Record<string, unknown>) => PtyHandle) | null {
  const resourcesPath = (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath
  const candidates = [
    'node-pty',
    '@lydell/node-pty',
    ...(resourcesPath ? [join(resourcesPath, 'app.asar', 'dsh', 'node_modules', 'node-pty')] : []),
    join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', '@lydell', 'node-pty'),
    join(process.cwd(), 'node_modules', '@lydell', 'node-pty'),
  ]
  for (const id of candidates) {
    try {
      const mod = require(id) as { spawn?: (file: string, args: string[], opts: Record<string, unknown>) => PtyHandle }
      if (typeof mod?.spawn === 'function') {
        return mod.spawn.bind(mod)
      }
    } catch {
      // Try next candidate.
    }
  }
  return null
}

const POSIX_PTY_SHIM = `
import os,pty,selectors,sys,fcntl,termios,struct
cols,rows=int(sys.argv[1]),int(sys.argv[2]);cmd=sys.argv[3:]
os.environ['TERM']='xterm-256color'
pid,fd=pty.fork()
if pid==0: os.execvp(cmd[0],cmd)
fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',rows,cols,0,0))
sel=selectors.DefaultSelector()
for f in (0,1,fd): os.set_blocking(f,False)
limit=65536;to_pty=bytearray();to_out=bytearray();stdin_eof=False;pty_eof=False
# Register read and write readiness separately for stdin/stdout, and use a
# combined mask for the one PTY master descriptor shared by both directions.
def watch(f,ev):
  try: key=sel.get_key(f)
  except KeyError: key=None
  if not ev:
    if key: sel.unregister(f)
  elif not key: sel.register(f,ev)
  elif key.events!=ev: sel.modify(f,ev)
while not pty_eof or to_out:
  watch(0,selectors.EVENT_READ if not stdin_eof and not pty_eof and len(to_pty)<limit else 0)
  watch(1,selectors.EVENT_WRITE if to_out else 0)
  watch(fd,(selectors.EVENT_READ if not pty_eof and len(to_out)<limit else 0) | (selectors.EVENT_WRITE if not pty_eof and to_pty else 0))
  for k,ev in sel.select():
    if k.fd==1:
      try: n=os.write(1,to_out[:16384]);del to_out[:n]
      except BlockingIOError: pass
    elif k.fd==fd:
      if ev&selectors.EVENT_READ:
        try: d=os.read(fd,4096)
        except BlockingIOError: d=None
        except OSError: d=b''
        if d==b'': pty_eof=True
        if d: to_out.extend(d)
      if ev&selectors.EVENT_WRITE and not pty_eof:
        # Keep each write below the raw PTY's input buffer size.
        try: n=os.write(fd,to_pty[:1024]);del to_pty[:n]
        except BlockingIOError: pass
        except OSError: to_pty.clear()
    else:
      try: d=os.read(0,4096)
      except BlockingIOError: d=None
      except OSError: d=b''
      if d==b'': stdin_eof=True
      if d: to_pty.extend(d)
_,st=os.waitpid(pid,0);sys.exit(os.WEXITSTATUS(st) if os.WIFEXITED(st) else 1)
`.trim()

export function buildWslPtyArgs(cols: number, rows: number, remoteCmdArgs: readonly string[]): string[] {
  return ['--', 'python3', '-u', '-c', POSIX_PTY_SHIM, String(cols), String(rows), ...remoteCmdArgs]
}

function wrapPtyChild(child: ChildProcessByStdio<Writable, Readable, Readable>): PtyHandle {
  const listeners = new Set<(ev: { exitCode: number | null }) => void>()
  let exited = false
  let exitCode: number | null = null
  const finish = (code: number | null) => {
    if (exited) return
    exited = true
    exitCode = code
    for (const cb of listeners) cb({ exitCode })
    listeners.clear()
  }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.on('close', finish)
  child.on('error', () => finish(null))
  child.stdin.on('error', () => {
    try { child.kill() } catch {}
    finish(null)
  })
  return {
    write: (d) => { if (!exited) child.stdin.write(d) },
    resize: () => {},
    kill: () => { try { child.kill() } catch {} },
    onData: (cb) => {
      child.stdout.on('data', cb)
      child.stderr.on('data', cb)
    },
    onExit: (cb) => {
      if (exited) cb({ exitCode })
      else listeners.add(cb)
    },
  }
}

export function spawnWslPty(cols: number, rows: number, remoteCmdArgs: readonly string[]): PtyHandle {
  const bin = process.platform === 'win32' ? 'wsl.exe' : 'python3'
  const args = buildWslPtyArgs(cols, rows, remoteCmdArgs)
  return wrapPtyChild(spawn(bin, process.platform === 'win32' ? args : args.slice(2), {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  }))
}

function createNativePtySpawner(): PtySpawner | null {
  const nodePty = tryLoadNodePty()
  if (!nodePty) return null
  return (file, args, opts) => nodePty(file, args, {
    name: 'xterm-256color',
    cols: opts.cols,
    rows: opts.rows,
    cwd: opts.cwd || process.cwd(),
    env: { ...process.env, ...opts.env, TERM: 'xterm-256color' },
    useConptyDll: process.platform === 'win32',
  })
}

function createFallbackPtySpawner(): PtySpawner {
  // The Windows pipe fallback is for local shells only.
  return (file, args, opts) => {
    const child = process.platform === 'win32'
      ? spawn(file, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn('python3', ['-u', '-c', POSIX_PTY_SHIM, String(opts.cols), String(opts.rows), file, ...args], {
          cwd: opts.cwd,
          env: { ...process.env, ...opts.env, TERM: 'xterm-256color' },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
    return wrapPtyChild(child)
  }
}

export interface TerminalInfo {
  readonly termId: string
  readonly kind: 'local' | 'ssh-login' | 'ssh-shell'
  readonly resourceId: string
  readonly title: string
  readonly buffer: string
  readonly alive: boolean
  readonly outputOffset: number
}

interface ActiveTerminal {
  readonly info: Omit<TerminalInfo, 'buffer' | 'alive' | 'outputOffset'>
  buffer: string
  alive: boolean
  outputOffset: number
  pendingChunk: string
  flushTimer?: ReturnType<typeof setTimeout>
  pollTimer?: ReturnType<typeof setInterval>
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: () => void
}

export class TerminalPool {
  private readonly ssh: SshManager
  private readonly emit: (ev: AimlabEvent) => void
  private readonly terminals = new Map<string, ActiveTerminal>()
  private readonly platform: NodeJS.Platform
  private readonly hasWsl?: boolean
  private readonly nativePty: PtySpawner | null
  private readonly spawnPty: PtySpawner

  constructor(ssh: SshManager, emit: (ev: AimlabEvent) => void, opts?: {
    readonly platform?: NodeJS.Platform
    readonly hasWsl?: boolean
    readonly nativePty?: PtySpawner | null
  }) {
    this.ssh = ssh
    this.emit = emit
    this.platform = opts?.platform ?? process.platform
    this.hasWsl = opts?.hasWsl
    this.nativePty = opts?.nativePty === undefined ? createNativePtySpawner() : opts.nativePty
    this.spawnPty = this.nativePty ?? createFallbackPtySpawner()
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((term) => this.snapshot(term))
  }

  private snapshot(entry: ActiveTerminal): TerminalInfo {
    return { ...entry.info, buffer: entry.buffer, alive: entry.alive, outputOffset: entry.outputOffset }
  }

  private loginTerminal(resourceId: string): ActiveTerminal | undefined {
    return [...this.terminals.values()].find((term) => term.info.kind === 'ssh-login' && term.info.resourceId === resourceId && term.alive)
  }

  private flushOutput(entry: ActiveTerminal): void {
    const data = entry.pendingChunk
    entry.pendingChunk = ''
    if (data) {
      this.emit({ type: 'terminal.data', termId: entry.info.termId, data, offset: entry.outputOffset - data.length })
    }
  }

  private pushOutput(entry: ActiveTerminal, data: string): void {
    if (!entry.alive) return
    entry.buffer = (entry.buffer + data).slice(-65536)
    entry.pendingChunk += data
    entry.outputOffset += data.length
    if (!entry.flushTimer) {
      entry.flushTimer = setTimeout(() => {
        entry.flushTimer = undefined
        this.flushOutput(entry)
      }, 16)
    }
  }

  private finishTerminal(entry: ActiveTerminal, code: number | null): void {
    if (!entry.alive) return
    entry.alive = false
    if (entry.pollTimer) {
      clearInterval(entry.pollTimer)
      entry.pollTimer = undefined
    }
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = undefined
    }
    this.flushOutput(entry)
    this.emit({ type: 'terminal.exit', termId: entry.info.termId, code })
  }

  async open(opts: {
    readonly kind: 'local' | 'ssh-login' | 'ssh-shell'
    readonly resourceId: string
    readonly cwd?: string
    readonly cols?: number
    readonly rows?: number
  }): Promise<TerminalInfo> {
    const termId = `term-${randomUUID().slice(0, 8)}`
    const cols = opts.cols ?? 100
    const rows = opts.rows ?? 28
    const res = this.ssh.getResourceOrThrow(opts.resourceId)

    if (opts.kind === 'local' || res.kind === 'local') {
      const shell = process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/bash')
      const pty = this.spawnPty(shell, [], { cols, rows, cwd: opts.cwd })
      const entry: ActiveTerminal = {
        info: { termId, kind: 'local', resourceId: 'local', title: '本机终端' },
        buffer: '',
        alive: true,
        outputOffset: 0,
        pendingChunk: '',
        write: (d) => pty.write(d),
        resize: (c, r) => pty.resize(c, r),
        kill: () => pty.kill(),
      }
      this.terminals.set(termId, entry)
      pty.onData((d) => this.pushOutput(entry, d))
      pty.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
      return this.snapshot(entry)
    }

    if (!res.ssh) throw new Error(`SSH config missing on resource ${res.id}`)
    const hasWsl = this.platform === 'win32' && (this.hasWsl ?? detectWslAvailable())
    const mode = resolveTransportMode(res.ssh, this.platform, hasWsl)

    if (opts.kind === 'ssh-login') {
      const existing = this.loginTerminal(res.id)
      if (existing) return this.snapshot(existing)
      if (mode === 'win_relay') {
        if (this.ssh.getRelay(res.id)?.isReady()) return this.open({ ...opts, kind: 'ssh-shell' })
        let entryRef: ActiveTerminal | null = null
        let earlyOutput = ''
        let earlyOutputLength = 0
        const useWslRelay = hasWsl
        const relaySpawner: PtySpawner | null = useWslRelay
          ? (file, args, o) => spawnWslPty(o.cols, o.rows, [file, ...args])
          : this.platform === 'win32' ? this.nativePty : this.spawnPty
        if (!relaySpawner) throw new Error('Windows OpenSSH 登录需要 ConPTY。当前无法加载原生终端组件。')
        const relay: WinRelaySession = this.ssh.startRelaySession(
          res.id,
          relaySpawner,
          (d) => {
            if (entryRef) this.pushOutput(entryRef, d)
            else {
              earlyOutput = (earlyOutput + d).slice(-65536)
              earlyOutputLength += d.length
            }
          },
          { useWsl: useWslRelay },
        )
        const entry: ActiveTerminal = {
          info: { termId, kind: 'ssh-login', resourceId: res.id, title: `登录 · ${res.name}` },
          buffer: '',
          alive: true,
          outputOffset: earlyOutputLength - earlyOutput.length,
          pendingChunk: '',
          write: (d) => relay.writeAuth(d),
          resize: (c, r) => relay.resizeAuth(c, r),
          kill: () => { if (!relay.isReady()) relay.close() },
        }
        entryRef = entry
        this.terminals.set(termId, entry)
        if (earlyOutput) this.pushOutput(entry, earlyOutput)
        this.pushOutput(
          entry,
          '\x1b[36m[AIMatterLab] 请在终端完成 2FA 登录并选择目标资产进入集群 Shell；出现命令行提示符后，点击上方「确认登录（转交连接）」即可转交并激活复用通道。\x1b[0m\r\n',
        )
        relay.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
        return this.snapshot(entry)
      }

      // OpenSSH ControlMaster (native or WSL)
      const current = await this.ssh.checkAlive(res.id, { autoConnect: false })
      const openedWhileChecking = this.loginTerminal(res.id)
      if (openedWhileChecking) return this.snapshot(openedWhileChecking)
      if (current.state === 'connected') return this.open({ ...opts, kind: 'ssh-shell' })
      const { sshSocket } = getControlSocketPath(this.ssh.db.dataDir, res.id, mode)
      const sshArgs = buildControlMasterArgs(res.ssh, sshSocket, mode)
      const epoch = this.ssh.markAuthenticating(res.id, mode)
      let pty: PtyHandle
      try {
        pty = mode === 'wsl_controlmaster'
          ? spawnWslPty(cols, rows, ['ssh', ...sshArgs])
          : this.spawnPty('ssh', sshArgs, { cols, rows })
      } catch (error) {
        this.ssh.finishAuthentication(res.id, epoch)
        throw error
      }
      const entry: ActiveTerminal = {
        info: { termId, kind: 'ssh-login', resourceId: res.id, title: `登录 · ${res.name}` },
        buffer: '',
        alive: true,
        outputOffset: 0,
        pendingChunk: '',
        write: (d) => pty.write(d),
        resize: (c, r) => pty.resize(c, r),
        kill: () => pty.kill(),
      }
      this.terminals.set(termId, entry)
      pty.onData((d) => this.pushOutput(entry, d))
      entry.pollTimer = setInterval(async () => {
        if (!entry.alive) return
        const snap = await this.ssh.checkAlive(res.id, { autoConnect: false }).catch(() => null)
        if (snap?.state === 'connected' && entry.pollTimer) {
          clearInterval(entry.pollTimer)
          entry.pollTimer = undefined
          this.pushOutput(entry, `\r\n\x1b[32m[AIMatterLab] OpenSSH ControlMaster (${mode}) 已建立，可复用！\x1b[0m\r\n`)
        }
      }, 1500)
      pty.onExit((ev) => {
        this.ssh.finishAuthentication(res.id, epoch)
        this.finishTerminal(entry, ev.exitCode)
      })
      return this.snapshot(entry)
    }

    // ssh-shell (reuses already authenticated channel)
    const status = await this.ssh.checkAlive(res.id, { autoConnect: false })
    if (status.state !== 'connected') {
      throw new Error(`请先点击「终端登录」完成 ${res.name} 的认证后再打开复用终端`)
    }
    if (mode === 'win_relay') {
      const relay = this.ssh.getRelay(res.id)
      if (!relay) throw new Error('Win SSH relay session missing')
      const ch: WinRelayChannel = await relay.openShell()
      const entry: ActiveTerminal = {
        info: { termId, kind: 'ssh-shell', resourceId: res.id, title: `终端 · ${res.name}` },
        buffer: '',
        alive: true,
        outputOffset: 0,
        pendingChunk: '',
        write: (d) => ch.write(d),
        resize: (c, r) => ch.resize(c, r),
        kill: () => ch.kill(),
      }
      this.terminals.set(termId, entry)
      ch.onData((d) => this.pushOutput(entry, d))
      ch.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
      return this.snapshot(entry)
    }

    const { sshSocket } = getControlSocketPath(this.ssh.db.dataDir, res.id, mode)
    const muxArgs = buildMuxExecArgs(res.ssh, sshSocket, { tty: true })
    const pty = mode === 'wsl_controlmaster'
      ? spawnWslPty(cols, rows, ['ssh', ...muxArgs])
      : this.spawnPty('ssh', muxArgs, { cols, rows })
    const entry: ActiveTerminal = {
      info: { termId, kind: 'ssh-shell', resourceId: res.id, title: `终端 · ${res.name}` },
      buffer: '',
      alive: true,
      outputOffset: 0,
      pendingChunk: '',
      write: (d) => pty.write(d),
      resize: (c, r) => pty.resize(c, r),
      kill: () => pty.kill(),
    }
    this.terminals.set(termId, entry)
    pty.onData((d) => this.pushOutput(entry, d))
    pty.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
    return this.snapshot(entry)
  }

  async activateRelay(resourceId: string): Promise<{ readonly activated: true; readonly status: ResourceStatusSnapshot }> {
    const relay = this.ssh.getRelay(resourceId)
    if (!relay) {
      throw new Error('当前没有待转交的终端登录会话，请先点击「终端登录 (2FA)」打开终端。')
    }
    const ok = await relay.confirmAuthenticated()
    if (!ok) {
      throw new Error('尚未检测到目标节点 Shell 响应，请先在终端完成 2FA 并选定资产进入集群命令行后再点击「确认登录（转交连接）」。')
    }
    await relay.startRelay()
    if (this.ssh.getRelay(resourceId) !== relay || !relay.isReady()) throw new Error('SSH 登录终端已断开，请重新登录。')
    this.ssh.markAuthenticated(resourceId, 'win_relay')
    for (const entry of this.terminals.values()) {
      if (entry.info.resourceId === resourceId && entry.info.kind === 'ssh-login' && entry.alive) {
        this.pushOutput(entry, '\r\n\x1b[32m[AIMatterLab] 已确认登录并转交连接！复用通道已激活。\x1b[0m\r\n')
      }
    }
    return { activated: true, status: this.ssh.getStatus(resourceId) }
  }

  writeInput(termId: string, data: string): void {
    const entry = this.terminals.get(termId)
    if (!entry || !entry.alive) return
    entry.write(data)
  }

  resize(termId: string, cols: number, rows: number): void {
    const entry = this.terminals.get(termId)
    if (!entry || !entry.alive) return
    entry.resize(cols, rows)
  }

  close(termId: string): void {
    const entry = this.terminals.get(termId)
    if (!entry) return
    entry.kill()
    this.finishTerminal(entry, null)
    this.terminals.delete(termId)
  }

  closeAll(): void {
    for (const id of [...this.terminals.keys()]) {
      this.close(id)
    }
  }
}
