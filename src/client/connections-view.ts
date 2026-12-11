import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { ResourceRecord, SchedulerKind, SshAuthMode } from '../shared/types.ts'
import {
  clientApi,
  getStoreSnapshot,
  subscribeStore,
  subscribeTerminalData,
  type TerminalSnapshot,
} from './api.ts'
import { h, React, type ClientContext } from './runtime.ts'

export interface ConnectionsViewProps {
  readonly ctx: ClientContext
  readonly sessionId: string
}

function XtermPane(props: {
  readonly terminal: TerminalSnapshot
  readonly fontSize: number
  readonly onInputError: (error: string) => void
}) {
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const termRef = React.useRef<Terminal | null>(null)
  const fitRef = React.useRef<FitAddon | null>(null)

  React.useEffect(() => {
    const el = hostRef.current
    if (!el) return
    const term = new Terminal({
      fontSize: props.fontSize,
      fontFamily: 'Consolas, "Cascadia Mono", Menlo, monospace',
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: '#11161d', foreground: '#e6edf3' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el)
    fit.fit()
    let writtenOffset: number | undefined
    let writtenFrom: number | undefined
    const writeOutput = (snapshot: TerminalSnapshot) => {
      const offset = snapshot.outputOffset ?? snapshot.buffer.length
      const start = offset - snapshot.buffer.length
      const backfilled = writtenFrom !== undefined && start < writtenFrom
      if (writtenOffset !== undefined && offset <= writtenOffset && !backfilled) return
      const reset = writtenOffset !== undefined && (writtenOffset < start || backfilled)
      if (reset) term.reset()
      const delta = writtenOffset === undefined || reset ? snapshot.buffer : snapshot.buffer.slice(writtenOffset - start)
      if (delta) term.write(delta)
      if (writtenFrom === undefined || reset) writtenFrom = start
      writtenOffset = offset
    }
    const termId = props.terminal.termId
    writeOutput(getStoreSnapshot().terminals.find((snapshot) => snapshot.termId === termId) ?? props.terminal)
    termRef.current = term
    fitRef.current = fit

    const d1 = term.onData((data) => {
      void clientApi.sendTerminalInput(termId, data).catch(() => {
        props.onInputError('终端输入发送失败。请确认当前终端提示，清空尚未提交的输入后重试。')
      })
    })
    const d2 = term.onResize(({ cols, rows }) => {
      void clientApi.resizeTerminal(termId, cols, rows)
    })
    const unsubData = subscribeTerminalData((snapshot) => {
      if (snapshot.termId === termId) writeOutput(snapshot)
    })
    const ro = new ResizeObserver(() => {
      try { fit.fit() } catch {}
    })
    ro.observe(el)

    return () => {
      ro.disconnect()
      unsubData()
      d1.dispose()
      d2.dispose()
      fit.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [props.terminal.termId, props.onInputError])

  React.useEffect(() => {
    if (!termRef.current) return
    termRef.current.options.fontSize = props.fontSize
    try { fitRef.current?.fit() } catch {}
  }, [props.fontSize])

  React.useEffect(() => {
    if (termRef.current) termRef.current.options.disableStdin = !props.terminal.alive
  }, [props.terminal.alive])

  return h('div', { ref: hostRef, className: 'aml-xterm-host' })
}

export function ConnectionsView({ sessionId }: ConnectionsViewProps) {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  const [activeTermId, setActiveTermId] = React.useState<string>('')
  const [editing, setEditing] = React.useState<{
    id?: string
    name: string
    host: string
    port: number
    username: string
    authMode: SshAuthMode
    bastionMenu: boolean
    preferWslControlMaster?: boolean
    identityFile: string
    proxyJump: string
    scheduler: SchedulerKind
    remoteWorkspaceRoot: string
    queueOrPartition: string
    gpus: string
  } | null>(null)
  const [transferForm, setTransferForm] = React.useState<{
    resourceId: string
    direction: 'upload' | 'download'
    localPath: string
    remotePath: string
  } | null>(null)
  const [transferring, setTransferring] = React.useState(false)
  const transferLock = React.useRef(false)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [activatingId, setActivatingId] = React.useState<string | null>(null)

  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot()), sessionId), [sessionId])

  React.useEffect(() => {
    if (snap.terminals.length > 0 && !snap.terminals.some((t) => t.termId === activeTermId)) {
      setActiveTermId(snap.terminals[snap.terminals.length - 1].termId)
    }
  }, [snap.terminals, activeTermId])

  const activeTerm = snap.terminals.find((t) => t.termId === activeTermId) ?? null

  const openTerm = async (kind: 'local' | 'ssh-login' | 'ssh-shell', resourceId: string) => {
    setNotice(null)
    try {
      const term = await clientApi.openTerminal(kind, resourceId)
      setActiveTermId(term.termId)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    }
  }

  const startEdit = (r?: ResourceRecord) => {
    setEditing({
      id: r?.id,
      name: r?.name ?? '',
      host: r?.ssh?.host ?? '',
      port: r?.ssh?.port ?? 22,
      username: r?.ssh?.username ?? '',
      authMode: r?.ssh?.authMode ?? 'interactive_2fa',
      bastionMenu: r?.ssh?.bastionMenu === true,
      preferWslControlMaster: r?.ssh?.preferWslControlMaster,
      identityFile: r?.ssh?.identityFile ?? '',
      proxyJump: r?.ssh?.proxyJump ?? '',
      scheduler: r?.scheduler ?? 'slurm',
      remoteWorkspaceRoot: r?.ssh?.remoteWorkspaceRoot ?? '~/aimatterlab',
      queueOrPartition: r?.schedulerDefaults?.partition || r?.schedulerDefaults?.queue || '',
      gpus: r?.schedulerDefaults?.gpus !== undefined ? String(r.schedulerDefaults.gpus) : '',
    })
  }

  const saveEdit = async () => {
    if (!editing || !editing.host.trim() || !editing.username.trim()) {
      setNotice('请填写主机地址与用户名')
      return
    }
    const qp = editing.queueOrPartition.trim()
    const gpusNum = editing.gpus.trim() ? Number(editing.gpus.trim()) : undefined
    await clientApi.saveResource({
      id: editing.id,
      name: editing.name.trim() || `${editing.username}@${editing.host}`,
      kind: 'ssh',
      scheduler: editing.scheduler,
      schedulerDefaults: {
        partition: editing.scheduler === 'slurm' && qp ? qp : undefined,
        queue: editing.scheduler === 'lsf' && qp ? qp : undefined,
        gpus: gpusNum && Number.isFinite(gpusNum) ? gpusNum : undefined,
      },
      ssh: {
        host: editing.host.trim(),
        port: Number(editing.port) || 22,
        username: editing.username.trim(),
        authMode: editing.authMode,
        bastionMenu: editing.bastionMenu || undefined,
        preferWslControlMaster: editing.preferWslControlMaster,
        identityFile: editing.identityFile.trim() || undefined,
        proxyJump: editing.proxyJump.trim() || undefined,
        remoteWorkspaceRoot: editing.remoteWorkspaceRoot.trim() || '~/aimatterlab',
      },
    })
    setEditing(null)
    setNotice('SSH 计算资源已保存')
  }

  const runProbeCluster = async (resourceId: string) => {
    setNotice(null)
    try {
      const out = await clientApi.probeResource(resourceId)
      const qCount = out.probe.queues.length
      setNotice(`集群探测完成：${out.probe.scheduler}${qCount > 0 ? ` · 发现 ${qCount} 个队列/分区 (${out.probe.queues.slice(0, 6).join(', ')})` : ''}`)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    }
  }

  const confirmRelayLogin = async (resourceId: string) => {
    setNotice(null)
    setActivatingId(resourceId)
    try {
      await clientApi.activateRelay(resourceId)
      setNotice('已确认登录并转交连接，复用通道已激活（正在自动探测集群信息）。')
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setActivatingId(null)
    }
  }

  const runTransfer = async () => {
    if (!transferForm?.localPath.trim() || !transferForm.remotePath.trim() || transferLock.current) return
    transferLock.current = true
    setTransferring(true)
    setNotice(null)
    try {
      const res = await clientApi.transferFile(
        transferForm.resourceId,
        transferForm.direction,
        transferForm.localPath,
        transferForm.remotePath,
      )
      setTransferForm(null)
      setNotice(`传输完成 (${res.method}${res.bytes ? `, ${res.bytes} bytes` : ''})`)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      transferLock.current = false
      setTransferring(false)
    }
  }

  return h(
    'div',
    { className: 'aml-conn-shell' },
    // Left resource & SSH connection management rail
    h(
      'aside',
      { className: 'aml-conn-rail' },
      h(
        'div',
        { className: 'aml-rail-header aml-conn-rail-head' },
        h('div', null, h('div', { className: 'aml-rail-title' }, '计算资源与 SSH 连接'), h('div', { className: 'aml-muted' }, '2FA 一次登录后全通道复用')),
        h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => startEdit() }, '+ 新建 SSH'),
      ),
      h(
        'div',
        { className: 'aml-conn-list' },
        snap.resources.map((res) => {
          const st = snap.sshStatuses[res.id]
          const state = st?.state ?? (res.kind === 'local' ? 'connected' : 'disconnected')
          const tone = state === 'connected' ? 'done' : state === 'authenticating' ? 'active' : state === 'error' ? 'error' : 'pending'
          return h(
            'div',
            { key: res.id, className: 'aml-conn-card' },
            h(
              'div',
              { className: 'aml-conn-card-top' },
              h('span', { className: `aml-dot aml-dot-${tone}` }),
              h('strong', null, res.name),
              h('span', { className: 'aml-tag' }, res.scheduler),
            ),
            res.kind === 'ssh' && res.ssh
              ? h(
                  'div',
                  { className: 'aml-muted' },
                  `${res.ssh.username}@${res.ssh.host}:${res.ssh.port} · ${st?.transportMode || (res.ssh.bastionMenu ? 'win_relay' : 'ssh')} · ${state === 'connected' ? '已连接(复用)' : state === 'authenticating' ? '等待登录/确认...' : state}`,
                )
              : h('div', { className: 'aml-muted' }, '本机直接执行'),
            res.clusterProbe
              ? h(
                  'div',
                  { className: 'aml-muted' },
                  `已探测: ${res.clusterProbe.scheduler}${res.clusterProbe.queues.length > 0 ? ` · 队列 ${res.clusterProbe.queues.length} 个` : ''}${res.clusterProbe.skillName ? ` · Skill: ${res.clusterProbe.skillName}` : ''}`,
                )
              : null,
            st?.error ? h('div', { className: 'aml-err-text' }, st.error) : null,
            h(
              'div',
              { className: 'aml-conn-btns' },
              res.kind === 'local'
                ? h(
                    React.Fragment,
                    null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void openTerm('local', 'local') }, '打开本机终端'),
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void runProbeCluster('local') }, '探测环境'),
                  )
                : h(
                    React.Fragment,
                    null,
                    state !== 'connected'
                      ? h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void openTerm('ssh-login', res.id) }, '终端登录 (2FA)')
                      : h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void openTerm('ssh-shell', res.id) }, '新建复用终端'),
                    state === 'authenticating' && st?.transportMode === 'win_relay'
                      ? h('button', {
                          type: 'button',
                          className: 'aml-btn aml-btn-primary',
                          disabled: activatingId === res.id,
                          onClick: () => void confirmRelayLogin(res.id),
                        }, activatingId === res.id ? '正在转交...' : '确认登录（转交连接）')
                      : null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void clientApi.checkSsh(res.id) }, '检查通道'),
                    state === 'connected'
                      ? h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void runProbeCluster(res.id) }, '探测集群')
                      : null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => setTransferForm({ resourceId: res.id, direction: 'upload', localPath: '', remotePath: res.ssh?.remoteWorkspaceRoot || '~' }) }, '传输'),
                    state === 'connected'
                      ? h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void clientApi.disconnectSsh(res.id) }, '断开')
                      : null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => startEdit(res) }, '编辑'),
                  ),
            ),
          )
        }),
      ),
    ),

    // Right embedded terminal workspace
    h(
      'div',
      { className: 'aml-conn-main' },
      notice ? h('div', { className: 'aml-notice' }, notice, h('button', { type: 'button', className: 'aml-btn-link', onClick: () => setNotice(null) }, '×')) : null,
      h(
        'div',
        { className: 'aml-term-tabs' },
        snap.terminals.map((t) =>
          h(
            'div',
            { key: t.termId, className: `aml-term-tab${t.termId === activeTerm?.termId ? ' is-active' : ''}` },
            h('button', { type: 'button', className: 'aml-term-tab-btn', onClick: () => setActiveTermId(t.termId) }, `${t.title}${t.alive ? '' : ' (已退出)'}`),
            h('button', { type: 'button', className: 'aml-term-tab-close', onClick: () => void clientApi.closeTerminal(t.termId) }, '×'),
          ),
        ),
        h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void openTerm('local', 'local') }, '+ 本机终端'),
        activeTerm && activeTerm.kind === 'ssh-login' && activeTerm.alive && snap.sshStatuses[activeTerm.resourceId]?.state === 'authenticating' && snap.sshStatuses[activeTerm.resourceId]?.transportMode === 'win_relay'
          ? h('button', {
              type: 'button',
              className: 'aml-btn aml-btn-primary',
              disabled: activatingId === activeTerm.resourceId,
              onClick: () => void confirmRelayLogin(activeTerm.resourceId),
            }, activatingId === activeTerm.resourceId ? '正在转交...' : '确认登录（转交连接）')
          : null,
      ),
      h(
        'div',
        { className: 'aml-term-stage' },
        activeTerm
          ? h(XtermPane, {
              key: activeTerm.termId,
              terminal: activeTerm,
              fontSize: snap.settings?.terminalFontSize ?? 13,
              onInputError: setNotice,
            })
          : h(
              'div',
              { className: 'aml-empty-state' },
              h('h3', null, '内置交互终端'),
              h('p', { className: 'aml-muted' }, '在左侧点击任意 SSH 连接的「终端登录 (2FA)」完成一次认证，后续作业提交、监视与 Agent 命令将自动复用通道。'),
            ),
      ),
    ),

    // Edit/New SSH modal
    editing
      ? h(
          'div',
          { className: 'aml-modal-backdrop', onClick: () => setEditing(null) },
          h(
            'div',
            { className: 'aml-modal aml-modal-sm', onClick: (e: Event) => e.stopPropagation() },
            h('div', { className: 'aml-modal-head' }, h('strong', null, editing.id ? '编辑 SSH 计算资源' : '新建 SSH 计算资源')),
            h(
              'div',
              { className: 'aml-form-grid' },
              h('label', null, '名称', h('input', { className: 'aml-input', value: editing.name, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, name: e.target.value }) })),
              h('label', null, '主机 Host', h('input', { className: 'aml-input', value: editing.host, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, host: e.target.value }) })),
              h('label', null, '端口 Port', h('input', { className: 'aml-input', type: 'number', value: String(editing.port), onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, port: Number(e.target.value) || 22 }) })),
              h('label', null, '用户名 Username', h('input', { className: 'aml-input', value: editing.username, placeholder: '如 user，或堡垒机直连 user/资产IP/目标账号', onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, username: e.target.value }) })),
              h(
                'label',
                null,
                '登录方式',
                h(
                  'select',
                  { className: 'aml-input', value: editing.authMode, onChange: (e: { target: HTMLSelectElement }) => setEditing({ ...editing, authMode: e.target.value as SshAuthMode }) },
                  h('option', { value: 'interactive_2fa' }, '交互式登录 / 2FA'),
                  h('option', { value: 'key' }, 'SSH 密钥免密'),
                ),
              ),
              h(
                'label',
                null,
                '作业系统（首次登录后自动探测更新）',
                h(
                  'select',
                  { className: 'aml-input', value: editing.scheduler, onChange: (e: { target: HTMLSelectElement }) => setEditing({ ...editing, scheduler: e.target.value as SchedulerKind }) },
                  h('option', { value: 'slurm' }, 'Slurm'),
                  h('option', { value: 'lsf' }, 'LSF'),
                  h('option', { value: 'direct' }, '直跑 (无调度器)'),
                ),
              ),
              h('label', null, '私钥路径 (可选)', h('input', { className: 'aml-input', value: editing.identityFile, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, identityFile: e.target.value }) })),
              h('label', null, '跳板机 ProxyJump (可选)', h('input', { className: 'aml-input', value: editing.proxyJump, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, proxyJump: e.target.value }) })),
              h('label', null, '默认分区 / 队列 (可选)', h('input', { className: 'aml-input', value: editing.queueOrPartition, placeholder: '留空则按集群探测结果由 Agent 与你确认', onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, queueOrPartition: e.target.value }) })),
              h('label', null, '默认 GPU 数 (可选)', h('input', { className: 'aml-input', type: 'number', min: 0, value: editing.gpus, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, gpus: e.target.value }) })),
              h('label', { className: 'aml-span-2' }, '远端工作根目录', h('input', { className: 'aml-input', value: editing.remoteWorkspaceRoot, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, remoteWorkspaceRoot: e.target.value }) })),
              h(
                'label',
                { className: 'aml-span-2 aml-check-row' },
                h('input', {
                  type: 'checkbox',
                  checked: editing.bastionMenu || editing.preferWslControlMaster === false,
                  disabled: editing.bastionMenu,
                  onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, preferWslControlMaster: !e.target.checked }),
                }),
                h('span', null, '在 Windows 上使用原生 OpenSSH'),
              ),
              h(
                'label',
                { className: 'aml-span-2 aml-check-row' },
                h('input', {
                  type: 'checkbox',
                  checked: editing.bastionMenu,
                  onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, bastionMenu: e.target.checked }),
                }),
                h('span', null, '堡垒机菜单模式（登录选资产后手动点击「确认登录」转交连接）'),
              ),
            ),
            h(
              'div',
              { className: 'aml-modal-foot' },
              editing.id ? h('button', { type: 'button', className: 'aml-btn aml-btn-danger', onClick: () => { void clientApi.deleteResource(editing.id!); setEditing(null) } }, '删除连接') : h('span', null),
              h(
                'div',
                { className: 'aml-modal-btns' },
                h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => setEditing(null) }, '取消'),
                h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void saveEdit() }, '保存'),
              ),
            ),
          ),
        )
      : null,

    // File transfer modal
    transferForm
      ? h(
          'div',
          { className: 'aml-modal-backdrop', onClick: () => { if (!transferLock.current) setTransferForm(null) } },
          h(
            'div',
            { className: 'aml-modal aml-modal-sm', onClick: (e: Event) => e.stopPropagation() },
            h('div', { className: 'aml-modal-head' }, h('strong', null, 'SSH 文件/目录流式传输')),
            h(
              'div',
              { className: 'aml-form-grid' },
              h(
                'label',
                { className: 'aml-span-2' },
                '方向',
                h(
                  'select',
                  { className: 'aml-input', disabled: transferring, value: transferForm.direction, onChange: (e: { target: HTMLSelectElement }) => setTransferForm({ ...transferForm, direction: e.target.value as 'upload' | 'download' }) },
                  h('option', { value: 'upload' }, '本机 → 远程计算资源'),
                  h('option', { value: 'download' }, '远程计算资源 → 本机'),
                ),
              ),
              h('label', { className: 'aml-span-2' }, '本机路径', h('input', { className: 'aml-input', disabled: transferring, value: transferForm.localPath, onChange: (e: { target: HTMLInputElement }) => setTransferForm({ ...transferForm, localPath: e.target.value }) })),
              h('label', { className: 'aml-span-2' }, '远程路径', h('input', { className: 'aml-input', disabled: transferring, value: transferForm.remotePath, onChange: (e: { target: HTMLInputElement }) => setTransferForm({ ...transferForm, remotePath: e.target.value }) })),
            ),
            h(
              'div',
              { className: 'aml-modal-foot' },
              h('span', null),
              h(
                'div',
                { className: 'aml-modal-btns' },
                h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', disabled: transferring, onClick: () => setTransferForm(null) }, '取消'),
                h('button', {
                  type: 'button', className: 'aml-btn aml-btn-primary', 'aria-busy': transferring,
                  disabled: transferring || !transferForm.localPath.trim() || !transferForm.remotePath.trim(),
                  onClick: () => void runTransfer(),
                }, transferring ? '传输中…' : '开始传输'),
              ),
            ),
          ),
        )
      : null,
  )
}
