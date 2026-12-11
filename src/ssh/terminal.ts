import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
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
sel=selectors.DefaultSelector();os.set_blocking(fd,False);os.set_blocking(0,False)
to_pty=bytearray();fd_m=selectors.EVENT_READ
sel.register(fd,fd_m,1);sel.register(0,selectors.EVENT_READ,0)
def write_all(f,d):
  mv=memoryview(d)
  while mv:
    n=os.write(f,mv)
    mv=mv[n:]
while True:
  for k,ev in sel.select():
    if k.data==1:
      if ev&selectors.EVENT_READ:
        try: d=os.read(fd,4096)
        except BlockingIOError: d=None
        except OSError: d=b''
        if d==b'': _,st=os.waitpid(pid,0);sys.exit(os.WEXITSTATUS(st) if os.WIFEXITED(st) else 1)
        if d: write_all(1,d)
      if ev&selectors.EVENT_WRITE and to_pty:
        try: n=os.write(fd,to_pty[:4096]);del to_pty[:n]
        except BlockingIOError: pass
        except OSError: to_pty.clear()
        if not to_pty and fd_m!=selectors.EVENT_READ:
          fd_m=selectors.EVENT_READ;sel.modify(fd,fd_m,1)
    else:
      try: d=os.read(0,4096)
      except BlockingIOError: d=None
      except OSError: d=b''
      if d==b'':
        try: sel.unregister(0)
        except Exception: pass
      elif d:
        to_pty.extend(d)
        if fd_m!=(selectors.EVENT_READ|selectors.EVENT_WRITE):
          fd_m=selectors.EVENT_READ|selectors.EVENT_WRITE;sel.modify(fd,fd_m,1)
`.trim()

export function buildWslPtyArgs(cols: number, rows: number, remoteCmdArgs: readonly string[]): string[] {
  return ['--', 'python3', '-u', '-c', POSIX_PTY_SHIM, String(cols), String(rows), ...remoteCmdArgs]
}

export function spawnWslPty(cols: number, rows: number, remoteCmdArgs: readonly string[]): PtyHandle {
  const child = spawn('wsl.exe', buildWslPtyArgs(cols, rows, remoteCmdArgs), {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return {
    write: (d) => { try { child.stdin.write(d) } catch {} },
    resize: () => {},
    kill: () => { try { child.kill() } catch {} },
    onData: (cb) => {
      child.stdout.on('data', (b: Buffer) => cb(b.toString('utf8')))
      child.stderr.on('data', (b: Buffer) => cb(b.toString('utf8')))
    },
    onExit: (cb) => {
      child.on('close', (code) => cb({ exitCode: code }))
    },
  }
}

function createFallbackPtySpawner(): PtySpawner {
  const nodePty = tryLoadNodePty()
  if (nodePty) {
    return (file, args, opts) => nodePty(file, args, {
      name: 'xterm-256color',
      cols: opts.cols,
      rows: opts.rows,
      cwd: opts.cwd || process.cwd(),
      env: { ...process.env, ...opts.env, TERM: 'xterm-256color' },
      useConptyDll: process.platform === 'win32',
    })
  }

  // Fallback without native node-pty: Python pty shim on POSIX, piped child on Windows
  return (file, args, opts) => {
    const child = process.platform === 'win32'
      ? spawn(file, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn('python3', ['-u', '-c', POSIX_PTY_SHIM, String(opts.cols), String(opts.rows), file, ...args], {
          cwd: opts.cwd,
          env: { ...process.env, ...opts.env, TERM: 'xterm-256color' },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
    return {
      write: (d) => { try { child.stdin.write(d) } catch {} },
      resize: () => {},
      kill: () => { try { child.kill() } catch {} },
      onData: (cb) => {
        child.stdout.on('data', (b: Buffer) => cb(b.toString('utf8')))
        child.stderr.on('data', (b: Buffer) => cb(b.toString('utf8')))
      },
      onExit: (cb) => {
        child.on('close', (code) => cb({ exitCode: code }))
      },
    }
  }
}

export interface TerminalInfo {
  readonly termId: string
  readonly kind: 'local' | 'ssh-login' | 'ssh-shell'
  readonly resourceId: string
  readonly title: string
  readonly buffer: string
  readonly alive: boolean
}

interface ActiveTerminal {
  readonly info: TerminalInfo
  buffer: string
  alive: boolean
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
  private readonly spawnPty: PtySpawner

  constructor(ssh: SshManager, emit: (ev: AimlabEvent) => void) {
    this.ssh = ssh
    this.emit = emit
    this.spawnPty = createFallbackPtySpawner()
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((t) => ({
      ...t.info,
      buffer: t.buffer,
      alive: t.alive,
    }))
  }

  private pushOutput(entry: ActiveTerminal, data: string): void {
    entry.buffer = (entry.buffer + data).slice(-65536)
    entry.pendingChunk += data
    if (!entry.flushTimer) {
      entry.flushTimer = setTimeout(() => {
        entry.flushTimer = undefined
        const chunk = entry.pendingChunk
        entry.pendingChunk = ''
        if (chunk) {
          this.emit({ type: 'terminal.data', termId: entry.info.termId, data: chunk })
        }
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
    if (entry.pendingChunk) {
      this.emit({ type: 'terminal.data', termId: entry.info.termId, data: entry.pendingChunk })
      entry.pendingChunk = ''
    }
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
        info: { termId, kind: 'local', resourceId: 'local', title: '本机终端', buffer: '', alive: true },
        buffer: '',
        alive: true,
        pendingChunk: '',
        write: (d) => pty.write(d),
        resize: (c, r) => pty.resize(c, r),
        kill: () => pty.kill(),
      }
      this.terminals.set(termId, entry)
      pty.onData((d) => this.pushOutput(entry, d))
      pty.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
      return { ...entry.info }
    }

    if (!res.ssh) throw new Error(`SSH config missing on resource ${res.id}`)
    const mode = resolveTransportMode(res.ssh)

    if (opts.kind === 'ssh-login') {
      if (mode === 'win_relay') {
        let entryRef: ActiveTerminal | null = null
        const useWslRelay = process.platform === 'win32' && detectWslAvailable()
        const relaySpawner: PtySpawner = useWslRelay
          ? (file, args, o) => spawnWslPty(o.cols, o.rows, [file, ...args])
          : this.spawnPty
        const relay: WinRelaySession = this.ssh.startRelaySession(
          res.id,
          relaySpawner,
          (d) => { if (entryRef) this.pushOutput(entryRef, d) },
          { useWsl: useWslRelay },
        )
        const entry: ActiveTerminal = {
          info: { termId, kind: 'ssh-login', resourceId: res.id, title: `登录 · ${res.name}`, buffer: '', alive: true },
          buffer: '',
          alive: true,
          pendingChunk: '',
          write: (d) => relay.writeAuth(d),
          resize: (c, r) => relay.resizeAuth(c, r),
          kill: () => relay.close(),
        }
        entryRef = entry
        this.terminals.set(termId, entry)
        this.pushOutput(
          entry,
          '\x1b[36m[AIMatterLab] 请在终端完成 2FA 登录并选择目标资产进入集群 Shell；出现命令行提示符后，点击上方「确认登录（转交连接）」即可转交并激活复用通道。\x1b[0m\r\n',
        )
        relay.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
        return { ...entry.info }
      }

      // OpenSSH ControlMaster (native or WSL)
      const { sshSocket } = getControlSocketPath(this.ssh.db.dataDir, res.id, mode)
      const sshArgs = buildControlMasterArgs(res.ssh, sshSocket)
      this.ssh.markAuthenticating(res.id, mode)
      const pty = mode === 'wsl_controlmaster'
        ? spawnWslPty(cols, rows, ['ssh', ...sshArgs])
        : this.spawnPty('ssh', sshArgs, { cols, rows })
      const entry: ActiveTerminal = {
        info: { termId, kind: 'ssh-login', resourceId: res.id, title: `登录 · ${res.name}`, buffer: '', alive: true },
        buffer: '',
        alive: true,
        pendingChunk: '',
        write: (d) => pty.write(d),
        resize: (c, r) => pty.resize(c, r),
        kill: () => pty.kill(),
      }
      this.terminals.set(termId, entry)
      pty.onData((d) => this.pushOutput(entry, d))
      entry.pollTimer = setInterval(async () => {
        if (!entry.alive) return
        const snap = await this.ssh.checkAlive(res.id).catch(() => null)
        if (snap?.state === 'connected') {
          if (entry.pollTimer) { clearInterval(entry.pollTimer); entry.pollTimer = undefined }
          this.pushOutput(entry, `\r\n\x1b[32m[AIMatterLab] OpenSSH ControlMaster (${mode}) 已建立，可复用！\x1b[0m\r\n`)
        }
      }, 1500)
      pty.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
      return { ...entry.info }
    }

    // ssh-shell (reuses already authenticated channel)
    const status = await this.ssh.checkAlive(res.id)
    if (status.state !== 'connected') {
      throw new Error(`请先点击「终端登录」完成 ${res.name} 的认证后再打开复用终端`)
    }
    if (mode === 'win_relay') {
      const relay = this.ssh.getRelay(res.id)
      if (!relay) throw new Error('Win SSH relay session missing')
      const ch: WinRelayChannel = await relay.openShell()
      const entry: ActiveTerminal = {
        info: { termId, kind: 'ssh-shell', resourceId: res.id, title: `终端 · ${res.name}`, buffer: '', alive: true },
        buffer: '',
        alive: true,
        pendingChunk: '',
        write: (d) => ch.write(d),
        resize: (c, r) => ch.resize(c, r),
        kill: () => ch.kill(),
      }
      this.terminals.set(termId, entry)
      ch.onData((d) => this.pushOutput(entry, d))
      ch.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
      return { ...entry.info }
    }

    const { sshSocket } = getControlSocketPath(this.ssh.db.dataDir, res.id, mode)
    const muxArgs = buildMuxExecArgs(res.ssh, sshSocket, { tty: true })
    const pty = mode === 'wsl_controlmaster'
      ? spawnWslPty(cols, rows, ['ssh', ...muxArgs])
      : this.spawnPty('ssh', muxArgs, { cols, rows })
    const entry: ActiveTerminal = {
      info: { termId, kind: 'ssh-shell', resourceId: res.id, title: `终端 · ${res.name}`, buffer: '', alive: true },
      buffer: '',
      alive: true,
      pendingChunk: '',
      write: (d) => pty.write(d),
      resize: (c, r) => pty.resize(c, r),
      kill: () => pty.kill(),
    }
    this.terminals.set(termId, entry)
    pty.onData((d) => this.pushOutput(entry, d))
    pty.onExit((ev) => this.finishTerminal(entry, ev.exitCode))
    return { ...entry.info }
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
