// The worker runs on the already authenticated POSIX SSH terminal. Each
// upstream PTY can impose a canonical line limit, even when this one is raw.
export const RELAY_PY = `
import base64,fcntl,hashlib,json,os,pty,selectors,signal,stat,struct,sys,tempfile,termios,tty

def serve(nonce):
  sel=selectors.DefaultSelector();chs={};kids={};uploads={};downloads={}
  buf=bytearray();parts=bytearray();out=bytearray();seq=0;in_seq=0
  pfx=('__AML_R_'+nonce+'__:').encode()
  def watch(fd,mask,tag):
    key=sel.get_map().get(fd)
    if key:
      if not mask: sel.unregister(fd)
      elif key.events!=mask: sel.modify(fd,mask,tag)
    elif mask: sel.register(fd,mask,tag)
  def send(*m):
    nonlocal seq
    seq+=1
    out.extend(pfx+json.dumps((seq,*m),separators=(',',':')).encode()+b':__AML_E__\\r\\n')
  def data(ch,d):
    for i in range(0,len(d),2048): send('data',ch,base64.b64encode(d[i:i+2048]).decode())
  def rsz(fd,c,r): fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',max(2,min(300,r)),max(10,min(500,c)),0,0))
  def fin(ch,row):
    if row['done'] and row['code'] is not None:
      del chs[ch];os.close(row['fd']);send('exit',ch,row['code'])
  def reap():
    for pid,ch in list(kids.items()):
      k,st=os.waitpid(pid,os.WNOHANG)
      if k:
        del kids[pid];row=chs.get(ch)
        if row: row['code']=os.waitstatus_to_exitcode(st) if hasattr(os,'waitstatus_to_exitcode') else (os.WEXITSTATUS(st) if os.WIFEXITED(st) else -os.WTERMSIG(st));fin(ch,row)
  def stop(ch):
    row=chs.pop(ch,None)
    if not row: return
    watch(row['fd'],0,ch)
    os.close(row['fd'])
    if row['pid'] in kids:
      try: os.killpg(row['pid'],signal.SIGHUP)
      except OSError: pass
    send('exit',ch,row['code'])
  def child(cmd):
    try: os.execvp(cmd[0],cmd)
    finally: os._exit(127)
  def open_ch(op,ch,args):
    reap()
    if ch in chs or len(chs)>=16: return send('error',ch,'channel_refused')
    if op=='open':
      pid,fd=pty.fork()
      if pid==0:
        try:
          rsz(0,args[0],args[1]);sh=os.environ.get('SHELL') or '/bin/sh'
          child(['/bin/sh','-c',args[2]] if args[2] else [sh,'-l'])
        finally: os._exit(127)
    else:
      rfd,wfd=os.pipe()
      try: pid=os.fork()
      except OSError: os.close(rfd);os.close(wfd);raise
      if pid==0:
        try:
          os.close(rfd);os.setsid()
          with open(os.devnull,'rb') as dn: os.dup2(dn.fileno(),0)
          os.dup2(wfd,1);os.dup2(wfd,2);os.close(wfd);child(['/bin/sh','-c',args[0]])
        finally: os._exit(127)
      os.close(wfd);fd=rfd
    kids[pid]=ch;os.set_blocking(fd,False)
    chs[ch]={'pid':pid,'fd':fd,'code':None,'pty':op=='open','pend':bytearray(),'done':False}
    send('opened',ch,pid)
  def cancel_upload(ch):
    row=uploads.pop(ch,None)
    if row:
      f,tmp,_,_,_=row
      try: f.close()
      except OSError: pass
      try: os.unlink(tmp)
      except FileNotFoundError: pass
  def cancel_download(ch):
    row=downloads.pop(ch,None)
    if row: row[0].close()
  def path(p): return os.path.expanduser(p) if p=='~' or p.startswith('~/') else p
  def handle(op,ch,args):
    if op=='ping': send('pong',ch)
    elif op in ('open','exec'): open_ch(op,ch,args)
    elif op=='fput':
      if ch in uploads: raise ValueError('file_already_open')
      p=path(args[0])
      if len(args)>1 and os.path.isdir(p):
        name=args[1]
        if not name or name in ('.','..') or name!=os.path.basename(name): raise ValueError('invalid_upload_filename')
        p=os.path.join(p,name)
      parent=os.path.dirname(p) or '.'
      os.makedirs(parent,exist_ok=True)
      f=tempfile.NamedTemporaryFile(mode='wb',dir=parent,prefix='.aimlab-upload-',delete=False)
      uploads[ch]=(f,f.name,p,0,hashlib.sha256());send('fok',ch,op,0)
    elif op in ('fdata','fend'):
      if ch not in uploads: raise ValueError('file_not_open')
      f,tmp,p,count,digest=uploads[ch]
      if op=='fdata':
        if args[0]!=count: raise ValueError('upload_offset_mismatch')
        d=base64.b64decode(args[1],validate=True)
        if f.write(d)!=len(d): raise OSError('short upload write')
        count+=len(d);digest.update(d);uploads[ch]=(f,tmp,p,count,digest)
        send('fok',ch,op,count)
      else:
        if args[0]!=count or args[1]!=digest.hexdigest(): raise ValueError('upload_integrity_mismatch')
        f.close();os.replace(tmp,p);del uploads[ch]
        send('fok',ch,op,count)
    elif op=='fabort': cancel_upload(ch)
    elif op=='fget':
      p=path(args[0])
      f=open(p,'rb');downloads[ch]=(f,0,hashlib.sha256())
      try: info=os.fstat(f.fileno())
      except OSError: info=None
      send('fready',ch,info.st_size if info and stat.S_ISREG(info.st_mode) else None)
    elif op=='fnext':
      f,count,digest=downloads[ch]
      if args[0]!=count: raise ValueError('download_offset_mismatch')
      d=f.read(16384)
      if d:
        data(ch,d);count+=len(d);digest.update(d);downloads[ch]=(f,count,digest);send('fmore',ch,count)
      else:
        cancel_download(ch);send('fdone',ch,count,digest.hexdigest())
    elif op=='fcancel': cancel_download(ch)
    elif ch in chs:
      row=chs[ch]
      if op=='close': stop(ch)
      elif op=='write' and row['pty'] and not row['done']:
        d=base64.b64decode(args[0],validate=True)
        if len(row['pend'])+len(d)>1048576: stop(ch);return
        row['pend'].extend(d)
      elif op=='resize' and row['pty'] and not row['done']: rsz(row['fd'],*args)
  def shutdown(*_): raise SystemExit(1)
  signal.signal(signal.SIGHUP,shutdown);signal.signal(signal.SIGTERM,shutdown)
  attrs=termios.tcgetattr(0) if os.isatty(0) else None
  flags=[fcntl.fcntl(fd,fcntl.F_GETFL) for fd in (0,1)]
  try:
    if attrs is not None: tty.setraw(0,termios.TCSANOW)
    for fd in (0,1): os.set_blocking(fd,False)
    send('ready',nonce)
    while True:
      # 0 and 1 are distinct descriptors, even on the same terminal. For a
      # child PTY both directions share its master fd, so combine their masks.
      room=len(out)<65536
      watch(0,selectors.EVENT_READ if room else 0,0)
      watch(1,selectors.EVENT_WRITE if out else 0,-1)
      for ch,row in chs.items():
        mask=(selectors.EVENT_READ if room else 0)|(selectors.EVENT_WRITE if row['pend'] else 0)
        watch(row['fd'],0 if row['done'] else mask,ch)
      for key,ev in sel.select(0.2):
        if key.data==-1:
          try: n=os.write(1,out[:16384]);del out[:n]
          except BlockingIOError: pass
          except OSError: return
        elif key.data==0:
          try: d=os.read(0,8192)
          except BlockingIOError: continue
          except OSError: return
          if not d: return
          buf.extend(d)
          while b'\\n' in buf:
            ln,_,rest=buf.partition(b'\\n');buf=bytearray(rest);ln=ln.rstrip(b'\\r')
            if not ln: continue
            # A lost line cannot be mistaken for the next message or ACK.
            count,mode,size,chunk=ln.split(b':',3);in_seq+=1
            if int(count)!=in_seq or mode not in (b'+',b'.'): raise ValueError('relay_input_frame_order')
            if not 0<len(chunk)<=3000 or len(chunk)!=int(size): raise ValueError('relay_input_frame_length')
            if len(parts)+len(chunk)>1048576: raise ValueError('relay_input_frame_too_large')
            parts.extend(chunk)
            if mode==b'+': continue
            op,ch,*args=json.loads(base64.b64decode(parts,validate=True));parts.clear()
            try: handle(op,ch,args)
            except Exception as e:
              if op in ('fput','fdata','fend','fabort'):
                try: cancel_upload(ch)
                except OSError: pass
                send('ferr',ch,op,str(e))
              else:
                if op in ('fget','fnext','fcancel'):
                  try: cancel_download(ch)
                  except OSError: pass
                send('error',ch,str(e))
        else:
          ch=key.data;row=chs.get(ch)
          if not row: continue
          fd=row['fd']
          if ev&selectors.EVENT_WRITE and row['pend']:
            try: n=os.write(fd,row['pend'][:4096]);del row['pend'][:n]
            except BlockingIOError: pass
            except OSError: row['pend'].clear()
          if ev&selectors.EVENT_READ and len(out)<65536:
            try: d=os.read(fd,8192)
            except BlockingIOError: continue
            except OSError: d=b''
            if d: data(ch,d)
            else: watch(fd,0,ch);row['done']=True;fin(ch,row)
      reap()
  finally:
    for ch in list(uploads):
      try: cancel_upload(ch)
      except OSError: pass
    for ch in list(downloads):
      try: cancel_download(ch)
      except OSError: pass
    for fd,flag in enumerate(flags):
      try: fcntl.fcntl(fd,fcntl.F_SETFL,flag)
      except OSError: pass
    if attrs is not None:
      try: termios.tcsetattr(0,termios.TCSANOW,attrs)
      except OSError: pass
serve(sys.argv[1])
`.trim()
