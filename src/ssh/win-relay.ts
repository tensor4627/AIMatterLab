import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { deflateSync } from 'node:zlib'
import type { SshConfig } from '../shared/types.ts'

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

const RELAY_PY = `
import base64,fcntl,json,os,pty,selectors,signal,struct,sys,termios
def serve(nonce):
  sel=selectors.DefaultSelector();chs={};kids={};wfiles={};rfiles={};buf=bytearray();out_buf=bytearray();out_reg=False;pfx=('__AML_R_'+nonce+'__:').encode();seq=0
  def send(*m):
    nonlocal seq,out_reg;seq+=1
    out_buf.extend(pfx+json.dumps((seq,*m),separators=(',',':')).encode()+b':__AML_E__\\r\\n')
    if not out_reg: sel.register(1,selectors.EVENT_WRITE,-1);out_reg=True
  def send_out(ch,d):
    for i in range(0,len(d),4096): send('data',ch,base64.b64encode(d[i:i+4096]).decode())
  def rsz(fd,c,r): fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',max(2,min(300,r)),max(10,min(500,c)),0,0))
  def reap():
    for pid,ch in list(kids.items()):
      k,st=os.waitpid(pid,os.WNOHANG)
      if k:
        del kids[pid];row=chs.get(ch)
        if row: row['code']=os.WEXITSTATUS(st) if os.WIFEXITED(st) else -os.WTERMSIG(st);fin(ch,row)
  def fin(ch,row):
    if row['done'] and row['code'] is not None: del chs[ch];os.close(row['fd']);send('exit',ch,row['code'])
  def stop(ch,rep=True):
    row=chs.pop(ch,None)
    if not row: return
    if not row['done']:
      try: sel.unregister(row['fd'])
      except Exception: pass
      row['done']=True
    try: os.close(row['fd'])
    except OSError: pass
    if row['pid'] in kids:
      try: os.killpg(row['pid'],signal.SIGHUP)
      except OSError: pass
    if rep: send('exit',ch,row['code'])
  def open_ch(op,ch,args):
    reap()
    if ch in chs or len(chs)>=16: return send('error',ch,'channel_refused')
    try:
      if op=='open':
        pid,fd=pty.fork()
        if pid==0:
          rsz(0,args[0],args[1]);sh=os.environ.get('SHELL') or '/bin/sh'
          os.execl('/bin/sh','sh','-c',args[2]) if args[2] else os.execl(sh,'-'+os.path.basename(sh))
      else:
        rfd,wfd=os.pipe();pid=os.fork()
        if pid==0:
          os.close(rfd);os.setsid()
          with open(os.devnull,'rb') as dn: os.dup2(dn.fileno(),0)
          os.dup2(wfd,1);os.dup2(wfd,2);os.close(wfd);os.execl('/bin/sh','sh','-c',args[0])
        os.close(wfd);fd=rfd
      kids[pid]=ch;os.set_blocking(fd,False)
      chs[ch]={'pid':pid,'fd':fd,'code':None,'pty':op=='open','pend':bytearray(),'done':False}
      sel.register(fd,selectors.EVENT_READ,ch);send('opened',ch,pid)
    except Exception as e:
      send('error',ch,str(e))
  try:
    a=termios.tcgetattr(0);a[3]&=~(termios.ECHO|termios.ICANON);termios.tcsetattr(0,termios.TCSANOW,a)
  except Exception: pass
  os.set_blocking(0,False);sel.register(0,selectors.EVENT_READ,0);send('ready',nonce)
  try:
    while True:
      for key,_ in sel.select(0.02 if rfiles else 0.2):
        if key.data==-1:
          if out_buf:
            try: n=os.write(1,out_buf[:16384]);del out_buf[:n]
            except BlockingIOError: pass
            except OSError: return
          if not out_buf and out_reg:
            try: sel.unregister(1)
            except Exception: pass
            out_reg=False
        elif key.data==0:
          try: d=os.read(0,8192)
          except BlockingIOError: d=None
          except OSError: return
          if d==b'': return
          if d:
            buf.extend(d)
            while b'\\n' in buf:
              ln,_,rest=buf.partition(b'\\n');buf=bytearray(rest);s=ln.strip()
              if not s: continue
              ch_cur=0
              try:
                op,ch_cur,*args=json.loads(s)
                if op=='ping': send('pong',ch_cur)
                elif op in ('open','exec'): open_ch(op,ch_cur,args)
                elif op=='fput':
                  p=os.path.expanduser(args[0]);pd=os.path.dirname(p)
                  if pd: os.makedirs(pd,exist_ok=True)
                  wfiles[ch_cur]=open(p,'wb');send('fok',ch_cur,0)
                elif op=='fdata':
                  wf=wfiles.get(ch_cur)
                  if not wf: send('ferr',ch_cur,'file_not_open')
                  else: wf.write(base64.b64decode(args[0]));send('fok',ch_cur,1)
                elif op=='fend':
                  wf=wfiles.pop(ch_cur,None)
                  if wf: wf.close()
                  send('fok',ch_cur,2)
                elif op=='fget':
                  p=os.path.expanduser(args[0])
                  rfiles[ch_cur]=open(p,'rb')
                elif ch_cur in chs:
                  if op=='close': stop(ch_cur)
                  elif op=='write' and chs[ch_cur]['pty']:
                    chs[ch_cur]['pend'].extend(base64.b64decode(args[0]));sel.modify(chs[ch_cur]['fd'],selectors.EVENT_READ|selectors.EVENT_WRITE,ch_cur)
                  elif op=='resize' and chs[ch_cur]['pty']: rsz(chs[ch_cur]['fd'],*args)
              except Exception as e:
                err_op='ferr' if 'op' in locals() and op in ('fput','fdata','fend') else 'error'
                try: send(err_op,ch_cur,str(e))
                except Exception: pass
        else:
          ch=key.data;row=chs.get(ch)
          if not row: continue
          try:
            if row['pend']:
              n=os.write(row['fd'],bytes(row['pend'][:4096]));del row['pend'][:n]
              if not row['pend']: sel.modify(row['fd'],selectors.EVENT_READ,ch)
            else:
              d=os.read(row['fd'],8192)
              if d: send_out(ch,d)
              else: sel.unregister(row['fd']);row['done']=True;fin(ch,row)
          except BlockingIOError:
            pass
          except OSError:
            try: sel.unregister(row['fd'])
            except Exception: pass
            row['done']=True;fin(ch,row)
      for rc in list(rfiles):
        while len(out_buf)<65536:
          try: d=rfiles[rc].read(16384)
          except OSError as e:
            rfiles.pop(rc).close();send('error',rc,str(e));break
          if d: send_out(rc,d)
          else:
            rfiles.pop(rc).close();send('exit',rc,0);break
      reap()
  finally:
    for f in wfiles.values():
      try: f.close()
      except Exception: pass
    for f in rfiles.values():
      try: f.close()
      except Exception: pass
serve(sys.argv[1])
`.trim()

const unstyle = (s: string): string =>
  s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
const shellQuote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'"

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
  putStream(source: NodeJS.ReadableStream, remotePath: string, timeoutMs?: number): Promise<{ readonly bytes: number }>
  putFile(localPath: string, remotePath: string, timeoutMs?: number): Promise<{ readonly bytes: number }>
  getFile(remotePath: string, localPath: string, timeoutMs?: number): Promise<{ readonly bytes: number }>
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
  const pyCmd = `import base64,zlib;exec(zlib.decompress(base64.b64decode('${relayZlib}')))`
  const bootstrap = `p=$(command -v python3 || command -v python) && exec "$p" -u -c ${shellQuote(pyCmd)}`

  const term = spawnPty(
    sshBin,
    opts?.commandOverride ? [...opts.commandOverride.args] : buildRelaySshArgs(ssh, useWsl ? 'linux' : process.platform),
    { cols: 120, rows: 30 },
  )
  let phase: 'prompt' | 'authenticated' | 'starting' | 'ready' | 'closed' = 'prompt'
  let authTail = ''
  let preReadyTail = ''
  let probeSent = false
  let handoffResolve: ((ok: boolean) => void) | null = null
  let relayWait: { resolve: () => void; reject: (err: Error) => void } | null = null
  let relayCfg: { nonce: string; prefix: string; exitMarker: string; seq: number; tail: string } | null = null
  const pendingPings = new Map<string, { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const fileAcks = new Map<number, { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  let inFlightPing: Promise<void> | null = null
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null
  let consecutiveKeepaliveFailures = 0
  let serial = 0
  const exitCallbacks = new Set<(ev: { exitCode: number | null }) => void>()

  const channels = new Map<number, {
    onOpened: (ch: WinRelayChannel) => void
    onOpenErr: (err: Error) => void
    onData?: (data: string) => void
    onRawData?: (buf: Buffer) => void
    onExit?: (ev: { exitCode: number | null }) => void
    queued: string
    decoder: StringDecoder
    ended: boolean
    handle: WinRelayChannel
  }>()

  const sendFrame = (msg: unknown[]): void => {
    if (phase === 'closed') throw new Error('Win SSH relay closed')
    term.write(JSON.stringify(msg) + '\n')
  }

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
    for (const fa of fileAcks.values()) {
      clearTimeout(fa.timer)
      fa.reject(new Error(reason))
    }
    fileAcks.clear()
    for (const ch of channels.values()) {
      if (!ch.ended) {
        ch.ended = true
        ch.onOpenErr(new Error(reason))
        ch.onExit?.({ exitCode: null })
      }
    }
    channels.clear()
    onLost(reason)
  }

  const dispatch = (msg: unknown[]): void => {
    const [type, id, val] = msg as [string, unknown, unknown]
    if (type === 'pong') {
      const pending = pendingPings.get(String(id))
      if (pending) {
        pendingPings.delete(String(id))
        clearTimeout(pending.timer)
        pending.resolve()
      }
      return
    }
    if (type === 'fok') {
      const fa = fileAcks.get(Number(id))
      if (fa) {
        fileAcks.delete(Number(id))
        clearTimeout(fa.timer)
        fa.resolve()
      }
      return
    }
    if (type === 'ferr') {
      const fa = fileAcks.get(Number(id))
      if (fa) {
        fileAcks.delete(Number(id))
        clearTimeout(fa.timer)
        fa.reject(new Error(String(val)))
      }
      return
    }
    const ch = channels.get(Number(id))
    if (!ch) return
    if (type === 'opened') {
      ch.onOpened(ch.handle)
    } else if (type === 'data' && typeof val === 'string') {
      const rawBuf = Buffer.from(val, 'base64')
      if (ch.onRawData) {
        ch.onRawData(rawBuf)
        return
      }
      const text = ch.decoder.write(rawBuf)
      if (ch.onData) ch.onData(text)
      else ch.queued += text
    } else if (type === 'exit') {
      if (ch.ended) return
      ch.ended = true
      channels.delete(Number(id))
      const tail = ch.decoder.end()
      if (tail) {
        if (ch.onData) ch.onData(tail)
        else ch.queued += tail
      }
      ch.onExit?.({ exitCode: typeof val === 'number' ? val : null })
    } else if (type === 'error') {
      ch.ended = true
      channels.delete(Number(id))
      ch.onOpenErr(new Error(String(val)))
      ch.onExit?.({ exitCode: null })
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
        relayCfg.tail = buf.slice(-relayCfg.exitMarker.length)
        return
      }
      const payloadAt = start + relayCfg.prefix.length
      const endAt = buf.indexOf(':__AML_E__', payloadAt)
      if (endAt < 0) {
        relayCfg.tail = buf.slice(start)
        return
      }
      let parsed: [number, ...unknown[]]
      try {
        parsed = JSON.parse(buf.slice(payloadAt, endAt).replace(/[\r\n]/g, '')) as [number, ...unknown[]]
      } catch {
        buf = buf.slice(endAt + ':__AML_E__'.length)
        continue
      }
      buf = buf.slice(endAt + ':__AML_E__'.length)
      const [seq, ...rest] = parsed
      if (seq <= relayCfg.seq) continue
      relayCfg.seq = seq
      consecutiveKeepaliveFailures = 0
      if (phase === 'starting' && rest[0] === 'ready' && rest[1] === relayCfg.nonce) {
        phase = 'ready'
        if (!keepaliveTimer) {
          keepaliveTimer = setInterval(() => {
            if (phase !== 'ready' || inFlightPing) return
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
      const timer = setTimeout(() => {
        if (phase === 'starting') {
          phase = 'authenticated'
          relayCfg = null
          reject(new Error('Timed out starting remote SSH relay'))
        }
      }, 15000)
      relayWait = {
        resolve: () => { clearTimeout(timer); resolve() },
        reject: (err) => { clearTimeout(timer); reject(err) },
      }
      term.resize(500, 30)
      term.write(`/bin/sh -c ${shellQuote(bootstrap + ' ' + rNonce)}; printf '\\n%s%s\\n' '${exitA}' '${exitB}'\r`)
    })
  }

  const openChannel = async (ptyMode: boolean, command?: string): Promise<WinRelayChannel> => {
    await ensureRelay()
    const id = ++serial
    return new Promise<WinRelayChannel>((resolve, reject) => {
      const handle: WinRelayChannel = {
        write: (data) => {
          const buf = Buffer.from(data, 'utf8')
          for (let i = 0; i < buf.length; i += 8192) {
            sendFrame(['write', id, buf.subarray(i, i + 8192).toString('base64')])
          }
        },
        resize: (cols, rows) => sendFrame(['resize', id, cols, rows]),
        kill: () => sendFrame(['close', id]),
        onData: (fn) => {
          const entry = channels.get(id)
          if (!entry) return
          entry.onData = fn
          if (entry.queued) {
            fn(entry.queued)
            entry.queued = ''
          }
        },
        onExit: (fn) => {
          const entry = channels.get(id)
          if (!entry) { fn({ exitCode: null }); return }
          entry.onExit = fn
        },
      }
      channels.set(id, {
        onOpened: resolve,
        onOpenErr: reject,
        queued: '',
        decoder: new StringDecoder('utf8'),
        ended: false,
        handle,
      })
      sendFrame(ptyMode ? ['open', id, 120, 30, command ?? null] : ['exec', id, command ?? ''])
    })
  }

  const sessionApi: WinRelaySession = {
    writeAuth: (data) => {
      if (phase === 'prompt') term.write(data)
    },
    resizeAuth: (cols, rows) => {
      if (phase === 'prompt') term.resize(cols, rows)
    },
    isReady: () => phase === 'authenticated' || phase === 'starting' || phase === 'ready',
    isClosed: () => phase === 'closed',
    startRelay: () => ensureRelay(),
    async confirmAuthenticated() {
      if (phase === 'closed') return false
      if (phase !== 'prompt') return true
      authTail = ''
      probeSent = true
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          handoffResolve = null
          probeSent = false
          resolve(false)
        }, 4500)
        handoffResolve = (ok) => {
          clearTimeout(timer)
          resolve(ok)
        }
        term.write(probe)
      })
    },
    async check() {
      if (phase === 'closed' || phase === 'prompt') throw new Error('Not authenticated')
      if (phase !== 'ready') return
      if (inFlightPing) return inFlightPing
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
      const ch = await openChannel(false, command)
      return new Promise((resolve, reject) => {
        let out = ''
        const timer = setTimeout(() => {
          ch.kill()
          reject(new Error(`Remote command timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        ch.onData((d) => { out += d })
        ch.onExit((ev) => {
          clearTimeout(timer)
          resolve({ stdout: out, stderr: '', exitCode: ev.exitCode ?? 1 })
        })
      })
    },
    async putStream(source, remotePath, timeoutMs = 600_000) {
      await ensureRelay()
      const id = ++serial
      const sendFileOp = (op: 'fput' | 'fdata' | 'fend', arg?: string) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            fileAcks.delete(id)
            reject(new Error(`Remote file upload op ${op} timed out`))
          }, Math.min(timeoutMs, 30_000))
          fileAcks.set(id, { resolve, reject, timer })
          try {
            sendFrame(arg !== undefined ? [op, id, arg] : [op, id])
          } catch (err) {
            clearTimeout(timer)
            fileAcks.delete(id)
            reject(err instanceof Error ? err : new Error(String(err)))
          }
        })

      await sendFileOp('fput', remotePath)
      let bytes = 0
      let aborted = false
      try {
        for await (const rawChunk of source as AsyncIterable<Buffer | string>) {
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
          for (let i = 0; i < buf.byteLength; i += 24576) {
            const piece = buf.subarray(i, i + 24576)
            bytes += piece.byteLength
            await sendFileOp('fdata', piece.toString('base64'))
          }
        }
      } catch (err) {
        aborted = true
        try { sendFrame(['fend', id]) } catch {}
        throw err
      }
      if (!aborted) {
        await sendFileOp('fend')
      }
      return { bytes }
    },
    putFile: (localPath, remotePath, timeoutMs = 600_000) =>
      sessionApi.putStream(createReadStream(localPath, { highWaterMark: 24576 }), remotePath, timeoutMs),
    async getFile(remotePath, localPath, timeoutMs = 600_000) {
      await ensureRelay()
      mkdirSync(dirname(localPath), { recursive: true })
      const id = ++serial
      return new Promise<{ readonly bytes: number }>((resolve, reject) => {
        const ws = createWriteStream(localPath)
        let bytes = 0
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          channels.delete(id)
          ws.destroy()
          reject(new Error(`Remote file download timed out after ${timeoutMs}ms`))
        }, timeoutMs)

        const handle: WinRelayChannel = {
          write: () => {},
          resize: () => {},
          kill: () => {},
          onData: () => {},
          onExit: () => {},
        }
        channels.set(id, {
          onOpened: () => {},
          onOpenErr: (err) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            ws.destroy()
            reject(err)
          },
          onRawData: (buf) => {
            bytes += buf.byteLength
            ws.write(buf)
          },
          onExit: (ev) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            ws.end(() => {
              if (ev.exitCode === 0 || ev.exitCode === null) {
                resolve({ bytes })
              } else {
                reject(new Error(`Remote file download failed with code ${ev.exitCode}`))
              }
            })
          },
          queued: '',
          decoder: new StringDecoder('utf8'),
          ended: false,
          handle,
        })
        try {
          sendFrame(['fget', id, remotePath])
        } catch (err) {
          settled = true
          clearTimeout(timer)
          channels.delete(id)
          ws.destroy()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    openShell: (command) => openChannel(true, command),
    close: () => {
      try { term.kill() } catch {}
      failAll('ssh_disconnected_by_user')
    },
    onExit: (fn) => {
      if (phase === 'closed') fn({ exitCode: null })
      else exitCallbacks.add(fn)
    },
  }
  return sessionApi
}
