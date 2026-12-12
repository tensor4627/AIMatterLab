import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { ClusterProbeResult, ResourceRecord, SchedulerKind, SshAuthMode, TransferProgress } from '../shared/types.ts'
import {
  clientApi,
  getStoreSnapshot,
  subscribeTerminalData,
  type TerminalSnapshot,
} from './api.ts'
import { formatShortTime, h, React, useClientStore, type ClientContext } from './runtime.ts'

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
      fontFamily: getComputedStyle(el).getPropertyValue('--aml-font-mono').trim() || 'Consolas, "Microsoft YaHei", monospace',
      cursorBlink: !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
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

function ProbeDetails({ probe, scheduler }: { readonly probe: ClusterProbeResult; readonly scheduler: SchedulerKind }) {
  const [open, setOpen] = React.useState(false)
  const scope = probe.scope === 'basic' ? '基础探测' : probe.scope === 'full' ? '完整探测' : '旧版探测'
  const warnings = probe.warnings ?? []
  const output = (label: string, text?: string) => text
    ? h('div', null, h('div', { className: 'aml-subhead' }, label), h('pre', { className: 'aml-log-pre' }, text))
    : null
  return h(
    'details',
    {
      className: 'aml-muted',
      style: { overflowWrap: 'anywhere' },
      onToggle: (e: { currentTarget: HTMLDetailsElement }) => setOpen(e.currentTarget.open),
    },
    h('summary', { style: { cursor: 'pointer' } },
      `${scope} · ${probe.scheduler}`,
      probe.scheduler !== 'direct' ? ` · 队列/分区 ${probe.queues.length} 个` : '',
      warnings.length ? h('span', { style: { color: 'var(--aml-warn)' } }, ` · ${warnings.length} 条警告`) : null,
    ),
    open && h(
      'div',
      null,
      h('div', { title: probe.probedAt }, [formatShortTime(probe.probedAt), probe.hostname, probe.skillName && `Skill: ${probe.skillName}`].filter(Boolean).join(' · ')),
      !probe.scope ? h('div', null, '旧记录可能只包含部分队列和环境，请重新探测。') : null,
      scheduler !== probe.scheduler ? h('div', null, `提交仍使用已配置的 ${scheduler}。如需切换作业系统，请编辑连接。`) : null,
      probe.scope === 'basic' ? h('div', null, '基础探测仅检查作业系统和队列。完整探测还会检查 GPU 和软件环境。') : null,
      warnings.map((warning, key) => h('div', { key, style: { color: 'var(--aml-warn)' } }, warning)),
      output('队列 / 分区', probe.queues.join('、')),
      probe.queuesRaw ? h('details', null, h('summary', { style: { cursor: 'pointer' } }, '队列原始信息'), h('pre', { className: 'aml-log-pre' }, probe.queuesRaw)) : null,
      output('GPU', probe.gpuSummary),
      output('可执行文件', probe.executables),
      output('环境模块', probe.modules),
      output('Conda 环境', probe.condaEnvs),
      !probe.executables && !probe.modules && !probe.condaEnvs ? output('软件环境', probe.envSummary) : null,
    ),
  )
}

// Parse the line format only. The host validates option names, values and reserved fields.
function parseSlurmLines(text: string) {
  const options = new Map<string, string | true>()
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line) continue
    const match = /^--([a-z][a-z0-9_-]*)(?:=(\S+))?$/.exec(line)
    if (!match) throw new Error(`Slurm 选项第 ${index + 1} 行应为 --name=value 或 --flag。`)
    const [, key, value] = match
    if (options.has(key)) throw new Error(`Slurm 选项第 ${index + 1} 行重复指定了 --${key}。`)
    options.set(key, value ?? true)
  }
  return options.size ? Object.fromEntries(options) : undefined
}

const connectionLabels = {
  connected: '已连接', disconnected: '未连接', authenticating: '等待确认', error: '连接异常',
}

function formatBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let index = 0
  while (bytes >= 1024 && index < units.length - 1) { bytes /= 1024; index++ }
  return `${bytes.toFixed(index ? 1 : 0)} ${units[index]}`
}

function transferMeter(progress: TransferProgress | null, direction: 'upload' | 'download') {
  const phase = !progress ? '等待传输进度' : progress.stage === 'verify' ? '正在校验与保存'
    : progress.stage === 'archive' ? '正在上传压缩包' : direction === 'upload' ? '正在上传' : '正在下载'
  const total = progress?.totalBytes
  const bytes = progress?.bytes ?? 0
  const elapsed = progress?.elapsedMs ?? 0
  return h('div', { className: 'aml-transfer-progress' },
    h('strong', null, phase),
    total ? h('span', null, `${Math.floor(100 * bytes / total)}%`)
      : progress && total === undefined && progress.stage !== 'verify' ? h('span', null, '总量未知') : null,
    h('progress', { 'aria-label': phase, max: total || undefined, value: total ? bytes : undefined }),
    h('span', { title: `${bytes} 字节` }, formatBytes(bytes) + (total ? ` / ${formatBytes(total)}` : '')),
    elapsed >= 100 && bytes > 0 ? h('span', null, `平均 ${formatBytes(bytes * 1000 / elapsed)}/s`) : null,
  )
}

export function ConnectionsView({ sessionId }: ConnectionsViewProps) {
  const snap = useClientStore(sessionId)
  const [activeTermId, setActiveTermId] = React.useState<string>('')
  const [query, setQuery] = React.useState('')
  const [filter, setFilter] = React.useState('')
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
    partition: string
    queue: string
    account: string
    cpus: string
    walltime: string
    qos: string
    slurmLines: string
    gpus: string
    probeTimeoutSeconds: string
  } | null>(null)
  const [transferForm, setTransferForm] = React.useState<{
    resourceId: string
    direction: 'upload' | 'download'
    localPath: string
    remotePath: string
    error?: string
  } | null>(null)
  const [transferring, setTransferring] = React.useState(false)
  const [progress, setProgress] = React.useState<TransferProgress | null>(null)
  const transferLock = React.useRef(false)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [editError, setEditError] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [activatingId, setActivatingId] = React.useState<string | null>(null)
  const [probing, setProbing] = React.useState<readonly string[]>([])
  const queueField = editing?.scheduler === 'lsf' ? 'queue' : 'partition'
  const showError = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error))

  React.useEffect(() => {
    if (snap.terminals.length > 0 && !snap.terminals.some((t) => t.termId === activeTermId)) {
      setActiveTermId(snap.terminals[snap.terminals.length - 1].termId)
    }
  }, [snap.terminals, activeTermId])

  const activeTerm = snap.terminals.find((t) => t.termId === activeTermId) ?? null
  const terminalResource = activeTerm && snap.resources.find((r) => r.id === activeTerm.resourceId)
  const stateOf = (res: ResourceRecord) => snap.sshStatuses[res.id]?.state ?? (res.kind === 'local' ? 'connected' : 'disconnected')
  const needle = query.trim().toLowerCase()
  const resources = snap.resources.filter((r) => (!filter || stateOf(r) === filter) &&
    (!needle || [r.name, r.id, r.ssh?.host, r.ssh?.username].some((v) => v?.toLowerCase().includes(needle))))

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
    setEditError('')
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
      partition: r?.schedulerDefaults?.partition ?? '',
      queue: r?.schedulerDefaults?.queue ?? '',
      account: r?.schedulerDefaults?.account ?? '',
      cpus: r?.schedulerDefaults?.cpus?.toString() ?? '',
      walltime: r?.schedulerDefaults?.walltime ?? '',
      qos: r?.schedulerDefaults?.qos ?? '',
      slurmLines: Object.entries(r?.schedulerDefaults?.slurmOptions ?? {})
        .map(([key, value]) => value === true ? `--${key}` : `--${key}=${value}`).join('\n'),
      gpus: r?.schedulerDefaults?.gpus !== undefined ? String(r.schedulerDefaults.gpus) : '',
      probeTimeoutSeconds: r?.probeTimeoutSeconds?.toString() ?? '',
    })
  }

  const saveEdit = async () => {
    if (!editing || !editing.host.trim() || !editing.username.trim()) {
      throw new Error('请填写主机地址与用户名')
    }
    const gpusNum = editing.gpus.trim() ? Number(editing.gpus.trim()) : undefined
    const cpus = editing.cpus.trim() ? Number(editing.cpus) : undefined
    if (cpus !== undefined && (!Number.isSafeInteger(cpus) || cpus < 1)) throw new Error('默认 CPU 数须为正整数。')
    await clientApi.saveResource({
      id: editing.id,
      name: editing.name.trim() || `${editing.username}@${editing.host}`,
      kind: 'ssh',
      scheduler: editing.scheduler,
      probeTimeoutSeconds: editing.probeTimeoutSeconds ? Number(editing.probeTimeoutSeconds) : null,
      schedulerDefaults: {
        ...snap.resources.find((r) => r.id === editing.id)?.schedulerDefaults,
        ...(editing.scheduler === 'slurm' ? {
          account: editing.account.trim() || undefined,
          qos: editing.qos.trim() || undefined,
          slurmOptions: parseSlurmLines(editing.slurmLines),
        } : {}),
        partition: editing.partition.trim() || undefined,
        queue: editing.queue.trim() || undefined,
        cpus,
        walltime: editing.walltime.trim() || undefined,
        gpus: Number.isFinite(gpusNum) ? gpusNum : undefined,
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
    setNotice('SSH 计算资源已保存')
  }

  const commitEdit = async (remove = false) => {
    if (!editing || saving) return
    setSaving(true)
    setEditError('')
    try {
      if (remove && editing.id) {
        const { deleted } = await clientApi.deleteResource(editing.id)
        if (!deleted) throw new Error('未删除连接，请刷新后核对资源状态。')
        setNotice('SSH 计算资源已删除')
      } else {
        await saveEdit()
      }
      setEditing(null)
    } catch (error) {
      setEditError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const runProbeCluster = async (resourceId: string) => {
    setProbing((ids) => [...ids, resourceId])
    setNotice(null)
    try {
      const { probe } = await clientApi.probeResource(resourceId)
      setNotice(`探测完成${probe.warnings?.length ? `，有 ${probe.warnings.length} 条警告` : ''}。展开资源卡片中的探测结果查看详情。`)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setProbing((ids) => ids.filter((id) => id !== resourceId))
    }
  }

  const renderProbeButton = (res: ResourceRecord) => {
    const busy = probing.includes(res.id)
    return h('button', {
      type: 'button', className: 'aml-btn aml-btn-ghost', disabled: busy, 'aria-busy': busy,
      title: '完整探测作业系统、队列、GPU 和软件环境',
      onClick: () => void runProbeCluster(res.id),
    }, busy ? '正在探测…' : res.kind === 'local' ? '探测环境' : '探测集群')
  }

  const confirmRelayLogin = async (resourceId: string) => {
    setNotice(null)
    setActivatingId(resourceId)
    try {
      await clientApi.activateRelay(resourceId)
      setNotice('已转交连接，可在资源卡片查看探测结果。')
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setActivatingId(null)
    }
  }

  const renderRelayHandoff = (resourceId: string) => {
    const status = snap.sshStatuses[resourceId]
    if (status?.state !== 'authenticating' || status.transportMode !== 'win_relay') return null
    const busy = activatingId === resourceId
    return h('button', {
      type: 'button',
      className: 'aml-btn aml-btn-primary',
      disabled: busy,
      onClick: () => void confirmRelayLogin(resourceId),
    }, busy ? '正在转交...' : '确认登录（转交连接）')
  }

  const runTransfer = async () => {
    if (!transferForm?.localPath.trim() || !transferForm.remotePath.trim() || transferLock.current) return
    transferLock.current = true
    setProgress(null)
    setTransferring(true)
    setNotice(null)
    try {
      const res = await clientApi.transferFile(
        transferForm.resourceId,
        transferForm.direction,
        transferForm.localPath,
        transferForm.remotePath,
        setProgress,
      )
      setTransferForm(null)
      setNotice(`传输完成 · ${res.method}${res.bytes != null ? ` · ${formatBytes(res.bytes)}` : ''}`)
    } catch (err) {
      setTransferForm({ ...transferForm, error: err instanceof Error ? err.message : String(err) })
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
        h('div', { className: 'aml-resource-filters' },
          h('input', {
            type: 'search', className: 'aml-input', value: query, placeholder: '搜索资源或主机', 'aria-label': '搜索资源或主机',
            onChange: (e: { target: HTMLInputElement }) => setQuery(e.target.value),
          }),
          h('select',
            {
              className: 'aml-input', value: filter, 'aria-label': '按连接状态筛选',
              onChange: (e: { target: HTMLSelectElement }) => setFilter(e.target.value),
            },
            h('option', { value: '' }, '全部状态'),
            Object.entries(connectionLabels).map(([key, label]) => h('option', { key, value: key }, label)),
          ),
        ),
      ),
      h(
        'div',
        { className: 'aml-conn-list' },
        resources.length === 0 && (needle || filter) ? h('div', { className: 'aml-muted' },
          '没有匹配的资源。', h('button', {
            type: 'button', className: 'aml-btn-link', onClick: () => { setQuery(''); setFilter('') },
          }, '清除筛选'),
        ) : null,
        resources.map((res) => {
          const st = snap.sshStatuses[res.id]
          const state = stateOf(res)
          const tone = state === 'connected' ? 'done' : state === 'authenticating' ? 'active' : state === 'error' ? 'error' : 'pending'
          return h(
            'div',
            { key: res.id, className: 'aml-conn-card', 'data-state': state },
            h(
              'div',
              { className: 'aml-conn-card-top' },
              h('span', { className: `aml-dot aml-dot-${tone}` }),
              h('strong', { title: res.name }, res.name),
              h('span', { className: 'aml-tag' }, res.scheduler),
              h('span', { className: 'aml-connection-state' }, connectionLabels[state]),
            ),
            res.kind === 'ssh' && res.ssh
              ? h(
                  'div',
                  { className: 'aml-muted' },
                  `${res.ssh.username}@${res.ssh.host}:${res.ssh.port} · ${st?.transportMode || (res.ssh.bastionMenu ? 'win_relay' : 'ssh')}`,
                )
              : h('div', { className: 'aml-muted' }, '本机直接执行'),
            res.clusterProbe ? h(ProbeDetails, { probe: res.clusterProbe, scheduler: res.scheduler }) : null,
            st?.error ? h('div', { className: 'aml-err-text' }, st.error) : null,
            h(
              'div',
              { className: 'aml-conn-btns' },
              res.kind === 'local'
                ? h(
                    React.Fragment,
                    null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void openTerm('local', 'local') }, '打开本机终端'),
                    renderProbeButton(res),
                  )
                : h(
                    React.Fragment,
                    null,
                    state !== 'connected'
                      ? h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void openTerm('ssh-login', res.id) }, '终端登录 (2FA)')
                      : h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void openTerm('ssh-shell', res.id) }, '新建复用终端'),
                    renderRelayHandoff(res.id),
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void clientApi.checkSsh(res.id).catch(showError) }, '检查通道'),
                    state === 'connected' ? renderProbeButton(res) : null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => setTransferForm({ resourceId: res.id, direction: 'upload', localPath: '', remotePath: res.ssh?.remoteWorkspaceRoot || '~' }) }, '传输'),
                    state === 'connected'
                      ? h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void clientApi.disconnectSsh(res.id).catch(showError) }, '断开')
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
            h('button', { type: 'button', className: 'aml-term-tab-close', 'aria-label': `关闭终端 ${t.title}`, onClick: () => void clientApi.closeTerminal(t.termId).catch(showError) }, '×'),
          ),
        ),
        h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void openTerm('local', 'local') }, '+ 本机终端'),
        activeTerm?.kind === 'ssh-login' && activeTerm.alive ? renderRelayHandoff(activeTerm.resourceId) : null,
      ),
      activeTerm ? h('div', { className: 'aml-terminal-context' },
        h('strong', null, terminalResource?.name ?? activeTerm.resourceId),
        terminalResource?.ssh
          ? h('span', null, `${terminalResource.ssh.username}@${terminalResource.ssh.host}:${terminalResource.ssh.port}`)
          : null,
        h('span', null, !activeTerm.alive ? '已退出' : activeTerm.kind === 'local' ? '本机终端' : activeTerm.kind === 'ssh-login' ? 'SSH 登录' : 'SSH 终端'),
      ) : null,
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
              h('span', { className: 'aml-terminal-symbol', 'aria-hidden': true }, '>_'),
              h('h3', null, '内置交互终端'),
              h('p', { className: 'aml-muted' }, '选择计算资源打开终端。SSH 登录后，作业、文件传输与 Agent 命令共用该连接。'),
            ),
      ),
    ),

    // Edit/New SSH modal
    editing
      ? h(
          'div',
          { className: 'aml-modal-backdrop', onClick: () => { if (!saving) setEditing(null) } },
          h(
            'form',
            {
              className: 'aml-modal aml-modal-sm',
              onClick: (e: Event) => e.stopPropagation(),
              onSubmit: (e: Event) => {
                e.preventDefault()
                void commitEdit()
              },
            },
            h('div', { className: 'aml-modal-head' }, h('strong', null, editing.id ? '编辑 SSH 计算资源' : '新建 SSH 计算资源')),
            h(
              'div',
              { className: 'aml-form-grid', style: { overflowY: 'auto' } },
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
                '作业系统（提交时使用）',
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
              h('label', null, '默认分区 / 队列 (可选)', h('input', {
                className: 'aml-input', disabled: editing.scheduler === 'direct',
                value: editing.scheduler === 'direct' ? '' : editing[queueField],
                placeholder: editing.scheduler === 'direct' ? '直跑无需队列' : '可手填，留空使用集群默认值',
                onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, [queueField]: e.target.value }),
              })),
              h('label', null, '默认 GPU 数 (可选)', h('input', { className: 'aml-input', type: 'number', min: 0, value: editing.gpus, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, gpus: e.target.value }) })),
              editing.scheduler !== 'direct' && h('label', null, '默认 CPU 数（可选）', h('input', {
                className: 'aml-input', type: 'number', min: 1, step: 1, value: editing.cpus,
                placeholder: editing.scheduler === 'slurm' ? '每个任务的 CPU 数' : '作业 CPU 数',
                onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, cpus: e.target.value }),
              })),
              editing.scheduler !== 'direct' && h('label', null, '默认时限（可选）', h('input', {
                className: 'aml-input', value: editing.walltime, placeholder: editing.scheduler === 'slurm' ? '如 02:00:00' : '如 2:00',
                onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, walltime: e.target.value }),
              })),
              h('label', null, '远端工作根目录', h('input', { className: 'aml-input', value: editing.remoteWorkspaceRoot, onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, remoteWorkspaceRoot: e.target.value }) })),
              h('label', null, '每项探测超时（秒，1–600）', h('input', {
                className: 'aml-input', type: 'number', min: 1, max: 600, step: 1, value: editing.probeTimeoutSeconds,
                placeholder: '留空为 60 秒，不影响登录',
                onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, probeTimeoutSeconds: e.target.value }),
              })),
              editing.scheduler === 'slurm' ? h(
                'details',
                { className: 'aml-span-2' },
                h('summary', { style: { cursor: 'pointer' } }, 'Slurm 默认账户、QoS 和附加选项'),
                h('label', null, '默认账户（可选）', h('input', {
                  className: 'aml-input', value: editing.account, placeholder: '计费账户',
                  onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, account: e.target.value }),
                })),
                h('label', null, 'QoS（可选）', h('input', {
                  className: 'aml-input', value: editing.qos, placeholder: '仅填写名称，无需 --qos=',
                  onChange: (e: { target: HTMLInputElement }) => setEditing({ ...editing, qos: e.target.value }),
                })),
                h('label', null, '附加选项（每行一项）', h('textarea', {
                  className: 'aml-textarea aml-mono', rows: 3, spellCheck: false,
                  value: editing.slurmLines, placeholder: '--name=value\n--flag',
                  onChange: (e: { target: HTMLTextAreaElement }) => setEditing({ ...editing, slurmLines: e.target.value }),
                })),
                h('div', { className: 'aml-muted' }, '仅作为提交默认值，实际可用性和权限由集群决定。'),
              ) : null,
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
            editError ? h('div', { role: 'alert', className: 'aml-err-text', style: { overflowWrap: 'anywhere' } }, editError) : null,
            h(
              'div',
              { className: 'aml-modal-foot' },
              editing.id ? h('button', { type: 'button', disabled: saving, className: 'aml-btn aml-btn-danger', onClick: () => void commitEdit(true) }, '删除连接') : h('span', null),
              h(
                'div',
                { className: 'aml-modal-btns' },
                h('button', { type: 'button', disabled: saving, className: 'aml-btn aml-btn-ghost', onClick: () => setEditing(null) }, '取消'),
                h('button', { type: 'submit', disabled: saving, className: 'aml-btn aml-btn-primary' }, '保存'),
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
            h('div', { className: 'aml-modal-head' },
              h('strong', null, 'SSH 文件与目录传输'),
              h('span', { className: 'aml-tag' }, snap.resources.find((r) => r.id === transferForm.resourceId)?.name ?? transferForm.resourceId),
            ),
            h(
              'div',
              { className: 'aml-form-grid' },
              h(
                'label',
                { className: 'aml-span-2' },
                '方向',
                h(
                  'select',
                  { className: 'aml-input', disabled: transferring, value: transferForm.direction, onChange: (e: { target: HTMLSelectElement }) => setTransferForm({ ...transferForm, direction: e.target.value as 'upload' | 'download', error: undefined }) },
                  h('option', { value: 'upload' }, '本机 → 远程计算资源'),
                  h('option', { value: 'download' }, '远程计算资源 → 本机'),
                ),
              ),
              (transferForm.direction === 'upload' ? ['localPath', 'remotePath'] as const : ['remotePath', 'localPath'] as const).map((key, index) =>
                h('label', { key, className: 'aml-span-2' },
                  `${index === 0 ? '来源' : '目标'} · ${key === 'localPath' ? '本机路径' : '远程路径'}`,
                  h('input', {
                    className: 'aml-input', disabled: transferring, value: transferForm[key],
                    onChange: (e: { target: HTMLInputElement }) => setTransferForm({ ...transferForm, [key]: e.target.value, error: undefined }),
                  }),
                ),
              ),
            ),
            transferring ? transferMeter(progress, transferForm.direction) : null,
            transferForm.error && !transferring ? h('div', { role: 'alert', className: 'aml-alert-banner' }, transferForm.error) : null,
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
                }, transferring ? '传输中…' : transferForm.direction === 'upload' ? '开始上传' : '开始下载'),
              ),
            ),
          ),
        )
      : null,
  )
}
