import { hasLiveDependent, isException, isJobInProgress, mayStillRun } from '../shared/job-sort.ts'
import type { JobNodeState, JobRecord } from '../shared/types.ts'
import {
  clientApi,
  getStoreSnapshot,
  refreshBootstrap,
  sendPromptToSession,
} from './api.ts'
import { DagCanvas, jobNodeStatusLabel } from './dag-canvas.ts'
import { formatShortTime, h, React, useClientStore, type ClientContext } from './runtime.ts'

export interface JobsViewProps {
  readonly ctx: ClientContext
  readonly sessionId: string
}

function SvgLineChart(props: {
  readonly title: string
  readonly columns: readonly string[]
  readonly points: ReadonlyArray<readonly number[]>
}) {
  const [column, setColumn] = React.useState(1)
  const [point, setPoint] = React.useState<number | null>(null)
  const colIdx = props.columns.length > 1 ? Math.min(column, props.columns.length - 1) : 0
  const xLabel = colIdx ? props.columns[0] : '采样序号'
  const yLabel = props.columns[colIdx] || '数值'
  const w = 520
  const ht = 160
  const pad = 8
  const { valid, minX, maxX, minY, maxY, path, interval } = React.useMemo(() => {
    // Keep sample order. Missing values break the line and never become selectable points.
    const rows = props.points.map((row, i) => ({ x: colIdx ? row[0] : i + 1, y: row[colIdx], i }))
    const values = rows.filter(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))
    const xs = values.map((p) => p.x)
    const ys = values.map((p) => p.y)
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const scale = (v: number, lo: number, hi: number) => hi === lo ? 0.5 : (v - lo) / (hi - lo)
    const valid = values.map(({ x, y, i }) => ({
      x, y, i,
      px: pad + scale(x, minX, maxX) * (w - pad * 2),
      py: ht - pad - scale(y, minY, maxY) * (ht - pad * 2),
    }))
    const path = valid.map(({ px, py, i }, index) => {
      const connected = index > 0 && valid[index - 1].i === i - 1
      // A round zero-length segment keeps an isolated measurement visible.
      return (connected ? 'L' : 'M') + px.toFixed(1) + ',' + py.toFixed(1) + (connected ? '' : 'h0')
    }).join(' ')

    // Local and remote previews may already be downsampled. Only describe the returned x values.
    const steps = rows.slice(1).map(({ x }, i) => x - rows[i].x)
    let interval = colIdx ? '采样间隔未知' : '单列数据，原始间隔未知'
    if (colIdx && steps.length && steps.every(Number.isFinite)) {
      const low = Math.min(...steps)
      const high = Math.max(...steps)
      const format = (n: number) => Number(n.toPrecision(10))
      interval = high - low <= 1e-10 * Math.max(Math.abs(low), Math.abs(high))
        ? `预览点间隔 Δ${xLabel} = ${format(low)}`
        : `预览点间隔不等 · Δ${xLabel} 从 ${format(low)} 到 ${format(high)}`
    }
    return { valid, minX, maxX, minY, maxY, path, interval }
  }, [props.points, colIdx, xLabel])

  const current = Math.min(point ?? valid.length - 1, valid.length - 1)
  const active = valid[current]
  const inspect = (e: { currentTarget: HTMLElement; clientX: number; clientY: number }) => {
    const box = e.currentTarget.getBoundingClientRect()
    let nearest = 0
    let distance = Infinity
    valid.forEach(({ px, py }, i) => {
      const dx = px * box.width / w - (e.clientX - box.left)
      const dy = py * box.height / ht - (e.clientY - box.top)
      const d = dx * dx + dy * dy
      if (d < distance) { nearest = i; distance = d }
    })
    setPoint(nearest)
  }
  const move = (e: KeyboardEvent) => {
    let next: number
    switch (e.key) {
      case 'ArrowLeft': case 'ArrowDown': next = current - 1; break
      case 'ArrowRight': case 'ArrowUp': next = current + 1; break
      case 'Home': next = 0; break
      case 'End': next = valid.length - 1; break
      default: return
    }
    e.preventDefault()
    e.stopPropagation()
    setPoint(Math.max(0, Math.min(next, valid.length - 1)))
  }

  return h(
    'div',
    { className: 'aml-chart-card' },
    h(
      'div',
      { className: 'aml-chart-head' },
      h('strong', null, `${props.title} · ${valid.length} 个有效采样点`),
      props.columns.length > 1
        ? h(
            'select',
            {
              className: 'aml-input aml-input-sm',
              value: String(colIdx),
              'aria-label': '曲线纵轴',
              onChange: (e: { target: HTMLSelectElement }) => {
                setColumn(Number(e.target.value))
                setPoint(null)
              },
            },
            props.columns.map((c, idx) => (idx === 0 ? null : h('option', { key: idx, value: String(idx) }, c))),
          )
        : null,
    ),
    active ? h(React.Fragment, null,
      h('div', {
        className: 'aml-chart-inspect', role: 'slider', tabIndex: 0,
        'aria-label': `${props.title} · 选择采样点`, 'aria-valuemin': 1, 'aria-valuemax': valid.length,
        'aria-valuenow': current + 1, 'aria-valuetext': `${xLabel} ${active.x}，${yLabel} ${active.y}`,
        onPointerMove: inspect, onPointerDown: inspect, onKeyDown: move,
      },
        h('svg',
          { className: 'aml-chart-svg', 'aria-hidden': true, viewBox: `0 0 ${w} ${ht}`, preserveAspectRatio: 'none' },
          [pad, ht / 2, ht - pad].map((y) => h('line', {
            key: y, x1: pad, y1: y, x2: w - pad, y2: y, stroke: 'var(--aml-border-strong)', strokeDasharray: '4 4',
          })),
          h('path', { d: path, fill: 'none', stroke: 'var(--aml-accent)', strokeWidth: 2.5, strokeLinecap: 'round', vectorEffect: 'non-scaling-stroke' }),
        ),
        h('span', { className: 'aml-chart-cursor', style: { left: `${100 * active.px / w}%`, '--chart-y': `${100 * active.py / ht}%` } }),
      ),
      h('div', { className: 'aml-chart-reading' },
        h('span', null, `${current + 1} / ${valid.length}`),
        h('span', null, xLabel, ' ', h('b', null, String(active.x))),
        h('span', null, yLabel, ' ', h('b', null, String(active.y))),
      ),
      h('div', { className: 'aml-chart-interval' }, h('span', null, interval), h('span', null, '悬停或按 ← → 逐点查看')),
    ) : null,
    h('div', { className: 'aml-chart-range' },
      valid.length ? h('span', null, `${xLabel}　${minX} – ${maxX}`) : null,
      valid.length ? h('span', null, `${yLabel}　${minY} – ${maxY}`) : '该列没有有效数据',
      valid.length < props.points.length ? h('span', null, `${props.points.length - valid.length} 个缺失点`) : null,
    ),
  )
}

export function partialFailureSummary(nodes: readonly JobNodeState[] = []): string {
  const counts = new Map<string, number>()
  for (const { status } of nodes) counts.set(status, (counts.get(status) ?? 0) + 1)
  const parts = ['部分失败']
  for (const status of ['failed', 'running', 'queued', 'submitting', 'pending', 'unknown', 'completed', 'cancelled'] as const) {
    if (counts.has(status)) parts.push(`${counts.get(status)} ${jobNodeStatusLabel[status]}`)
  }
  return parts.join(' · ')
}

function statusLabel(job: JobRecord): string {
  if (job.cancelRequestedAt) return '取消待确认'
  if (job.status === 'partial_failed') return partialFailureSummary(job.nodes) + (job.errorHandled ? ' · 已处理' : '')
  if (job.status === 'completed') return job.needsAttention && !job.lastViewedAt ? '已完成 · 未查看' : '已完成'
  if (job.status === 'failed') {
    if (job.errorHandled) return '异常 · 已处理'
    return job.lastViewedAt ? '异常 · 待处理' : '异常 · 未查看'
  }
  if (job.status === 'unknown') {
    if (job.errorHandled) return '状态未知 · 已处理'
    return job.lastViewedAt ? '状态未知 · 待查明' : '状态未知 · 未查看'
  }
  if (job.status === 'running') return '运行中'
  if (job.status === 'queued') return '排队中'
  if (job.status === 'submitting') return '提交中'
  if (job.status === 'cancelled') return '已取消'
  return '等待中'
}

function parentsComplete(job: JobRecord, node: JobNodeState): boolean {
  const parents = node.parentNodeIds ?? job.flowEdges?.filter((e) => e.toNodeId === node.nodeId).map((e) => e.fromNodeId) ?? []
  return parents.every((id) => job.nodes.some((n) => n.nodeId === id && n.status === 'completed'))
}

function usePreview<T>(key: string, setNotice: (message: string) => void) {
  const [result, setResult] = React.useState<{ key: string; data?: T; loading: boolean } | null>(null)
  const latest = React.useRef<Promise<T> | null>(null)
  React.useEffect(() => {
    setResult(null)
    return () => { latest.current = null }
  }, [key])
  const load = async (request: Promise<T>) => {
    latest.current = request
    setResult({ key, loading: true })
    try {
      const data = await request
      if (request === latest.current) setResult({ key, data, loading: false })
    } catch (err) {
      if (request !== latest.current) return
      setResult(null)
      setNotice(err instanceof Error ? err.message : String(err))
    }
  }
  return { load, ...(result?.key === key ? result : {}) }
}

export function JobsView({ ctx, sessionId }: JobsViewProps) {
  const snap = useClientStore(sessionId)
  const [selectedJobId, setSelectedJobId] = React.useState<string>('')
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('')
  const [notice, setNotice] = React.useState<string | null>(null)
  const [deleteId, setDeleteId] = React.useState<string | null>(null)
  const deleteTarget = snap.jobs.find((job) => job.id === deleteId)
  const [deleting, setDeleting] = React.useState(false)

  const selectedJob = React.useMemo(
    () => snap.jobs.find((j) => j.id === selectedJobId) ?? snap.jobs[0] ?? null,
    [snap.jobs, selectedJobId],
  )

  const selectedNode: JobNodeState | null = React.useMemo(() => {
    if (!selectedJob) return null
    return selectedJob.nodes.find((n) => n.nodeId === selectedNodeId) ?? selectedJob.nodes[0] ?? null
  }, [selectedJob, selectedNodeId])

  const retryNode = selectedJob && selectedNode?.status === 'failed' && selectedJob.status !== 'cancelled' &&
    !selectedJob.cancelRequestedAt && !selectedJob.nodes.some((n) => n.status === 'submitting') &&
    parentsComplete(selectedJob, selectedNode) ? selectedNode : null

  const controlSelectedJob = async (action: 'cancel' | 'reconcile' | 'retry' | 'ack_error', nodeId?: string) => {
    if (!selectedJob) return
    setNotice(null)
    try {
      const { job } = await clientApi.controlJob(selectedJob.id, action, nodeId)
      if (job.cancelRequestedAt) setNotice('已记录取消请求，等待确认远端停止。')
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    }
  }

  const previewKey = JSON.stringify([selectedJob?.id, selectedNode?.nodeId, selectedNode?.attemptId])
  const { data: logs, loading: loadingLogs, load } = usePreview<Awaited<ReturnType<typeof clientApi.inspectJobLogs>>>(previewKey, setNotice)
  const { data: plotData, load: loadPlot } = usePreview<Awaited<ReturnType<typeof clientApi.sampleJobPlot>>>(previewKey, setNotice)
  const loadLogs = () => {
    if (selectedJob && selectedNode) {
      void load(clientApi.inspectJobLogs(selectedJob.id, selectedNode.nodeId, getStoreSnapshot().settings?.logTailLines))
    }
  }
  React.useEffect(loadLogs, [previewKey])

  const handleSelectJob = async (job: JobRecord) => {
    setSelectedJobId(job.id)
    setSelectedNodeId(job.nodes[0]?.nodeId ?? '')
    if (job.needsAttention && !job.lastViewedAt) {
      await clientApi.markJobViewed(job.id).catch(() => {})
    }
  }

  const handleAskAgentDiagnose = async (job: JobRecord, node?: JobNodeState | null) => {
    if (job.status === 'partial_failed' && node?.status !== 'failed') node = job.nodes.find((n) => n.status === 'failed')
    const target = node ? `节点「${node.label}」` : `作业「${job.title}」`
    const sent = await sendPromptToSession(
      ctx,
      sessionId,
      `请诊断修复异常作业 ${job.id}（${target}，状态=${job.status}，资源=${job.resourceId}）。\n异常摘要：${node?.errorSummary || job.errorSummary || '请先调用 aimlab_job(action="inspect", jobId="' + job.id + '") 查看日志与产物。'}`,
    )
    setNotice(sent ? '已将异常诊断请求发送至当前会话 Agent' : '请在下方对话栏向 Agent 描述此作业异常')
  }

  const dagGraphData = React.useMemo(() => {
    if (!selectedJob || selectedJob.kind !== 'workflow') return null
    const linkedWorkflow = snap.workflows.find((w) => w.id === selectedJob.workflowId)
    const nodes = selectedJob.nodes.map((jn) => {
      const wfNode = linkedWorkflow?.nodes.find((wn) => wn.id === jn.nodeId)
      return {
        id: jn.nodeId,
        label: jn.label,
        toolId: jn.toolId,
        toolName: wfNode && wfNode.toolId === jn.toolId ? wfNode.toolName : jn.toolId,
        resourceId: jn.resourceId,
        params: jn.paramsSnapshot,
        inputs: jn.ports?.inputs ?? [],
        outputs: jn.ports?.outputs ?? (jn.outputs ?? []).map((name) => ({ name })),
        concreteFiles: jn.concreteFiles,
        status: 'ready' as const,
      }
    })
    // Legacy records may have dependencies but no port or artifact labels.
    const edges = selectedJob.flowEdges ?? selectedJob.nodes.flatMap(({ nodeId, parentNodeIds }) => {
      const inputs = linkedWorkflow?.edges.filter((e) => e.toNodeId === nodeId) ?? []
      if (!parentNodeIds || (inputs.length === parentNodeIds.length && inputs.every((e, i) => e.fromNodeId === parentNodeIds[i]))) return inputs
      return parentNodeIds.map((fromNodeId, i) => ({
        id: JSON.stringify([nodeId, i]), fromNodeId, toNodeId: nodeId, fromPort: '', toPort: '',
      }))
    })
    return { nodes, edges }
  }, [selectedJob, snap.workflows])

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return
    const target = deleteTarget
    setDeleting(true)
    try {
      const res = await clientApi.deleteJob(target.id)
      setDeleteId(null)
      if (selectedJobId === target.id) {
        setSelectedJobId('')
        setSelectedNodeId('')
      }
      setNotice(
        res.backgroundStopQueued
          ? `已删除作业「${target.title}」，后台任务正在从作业系统中彻底停止当前及后续步骤。`
          : `已删除作业记录「${target.title}」。`,
      )
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
      setDeleteId(null)
    } finally {
      setDeleting(false)
    }
  }

  const renderPendingStopsBanner = () => {
    if (!snap.pendingStops || snap.pendingStops.length === 0) return null
    const summary = snap.pendingStops
      .map((s) => `${s.title} (${s.resourceId}${s.lastError ? ` · ${s.lastError}` : ''})`)
      .join('；')
    return h(
      'div',
      { className: 'aml-stop-banner' },
      h('strong', null, `后台彻底停止任务进行中 (${snap.pendingStops.length})`),
      h('div', { className: 'aml-muted' }, summary),
    )
  }

  const disconnectedResources = (job: JobRecord) => {
    if (!isJobInProgress(job)) return ''
    const ids = new Set(job.nodes.filter((n) => mayStillRun(n.status) && (n.status !== 'pending' || parentsComplete(job, n))).map((n) => n.resourceId))
    if (!ids.size) ids.add(job.resourceId)
    return snap.resources.filter((r) => ids.has(r.id) && r.kind === 'ssh' && snap.sshStatuses[r.id]?.state !== 'connected')
      .map((r) => r.name).join('、')
  }

  const renderDeleteModal = () => {
    if (!deleteTarget) return null
    const active = isJobInProgress(deleteTarget)
    const activeNodeCount = deleteTarget.nodes.filter((node) => mayStillRun(node.status)).length
    const disconnected = disconnectedResources(deleteTarget)
    return h(
      'div',
      {
        className: 'aml-modal-backdrop',
        onClick: () => { if (!deleting) setDeleteId(null) },
      },
      h(
        'div',
        {
          className: 'aml-modal aml-modal-sm',
          onClick: (e: { stopPropagation: () => void }) => e.stopPropagation(),
        },
        h(
          'div',
          { className: 'aml-modal-head' },
          h('strong', null, active ? '⚠️ 警告：删除进行中的作业' : '确认删除作业记录'),
          h(
            'button',
            { type: 'button', className: 'aml-btn-link', disabled: deleting, onClick: () => setDeleteId(null) },
            '×',
          ),
        ),
        active
          ? h(
              'div',
              { className: 'aml-alert-banner' },
              h(
                'div',
                null,
                `作业「${deleteTarget.title}」仍在进行中（当前状态：${statusLabel(deleteTarget)}，未结束节点：${activeNodeCount} 个，目标资源：${deleteTarget.resourceId} / ${deleteTarget.scheduler}）。`,
              ),
              h(
                'div',
                { style: { marginTop: '6px' } },
                '确定删除后，记录将立即从面板移除，同时后台停止任务会从作业系统中彻底终止该作业的当前步骤与所有后续依赖步骤，并阻止未派发节点继续提交。',
              ),
              disconnected
                ? h(
                    'div',
                    { style: { marginTop: '6px', fontWeight: 600 } },
                    `SSH 连接「${disconnected}」已断开，后台会保留停止请求并在重新连接后继续处理。`,
                  )
                : null,
            )
          : h(
              'div',
              { className: 'aml-muted' },
              `确定删除作业「${deleteTarget.title}」的记录吗？仅从作业面板移除记录，不会删除本机或集群磁盘上已生成的输出文件。`,
            ),
        h(
          'div',
          { className: 'aml-modal-foot' },
          h('span', { className: 'aml-muted' }, `ID: ${deleteTarget.id}`),
          h(
            'div',
            { className: 'aml-modal-btns' },
            h(
              'button',
              { type: 'button', className: 'aml-btn aml-btn-ghost', disabled: deleting, onClick: () => setDeleteId(null) },
              '取消',
            ),
            h(
              'button',
              { type: 'button', className: 'aml-btn aml-btn-danger', disabled: deleting, onClick: () => void handleConfirmDelete() },
              deleting ? '正在删除...' : active ? '确认删除并彻底停止' : '确认删除',
            ),
          ),
        ),
      ),
    )
  }

  if (snap.jobs.length === 0) {
    return h(
      'div',
      { className: 'aml-empty-state' },
      renderPendingStopsBanner(),
      notice ? h('div', { className: 'aml-notice' }, notice, h('button', { type: 'button', className: 'aml-btn-link', onClick: () => setNotice(null) }, '×')) : null,
      h('h3', null, '暂无已提交的作业'),
      h('p', { className: 'aml-muted' }, '在「流程」页签点击提交运行，或在对话中委托 Agent 提交本地/集群任务。'),
      h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void refreshBootstrap(sessionId) }, '刷新'),
    )
  }

  return h(
    'div',
    { className: 'aml-jobs-shell' },
    // Leftmost global 3-tier sorted job list
    h(
      'aside',
      { className: 'aml-rail aml-jobs-rail' },
      h(
        'div',
        { className: 'aml-rail-header' },
        h('div', { className: 'aml-rail-title' }, '全局作业队列'),
        h('div', { className: 'aml-muted' }, `共 ${snap.jobs.length} 项 · 未读/异常置顶`),
      ),
      h(
        'div',
        { className: 'aml-rail-list' },
        snap.jobs.map((job) => {
          const active = job.id === selectedJob?.id
          const isAlert = job.needsAttention && isException(job.status)
          const isUnreadDone = job.needsAttention && job.status === 'completed'
          return h(
            'div',
            {
              key: job.id,
              role: 'button',
              tabIndex: 0,
              'aria-current': active ? 'true' : undefined,
              'data-status': job.status,
              className: `aml-job-item${active ? ' is-selected' : ''}${isAlert ? ' is-alert' : isUnreadDone ? ' is-unread' : ''}`,
              onClick: () => void handleSelectJob(job),
              onKeyDown: (e: { key: string; target: EventTarget; currentTarget: EventTarget; preventDefault: () => void }) => {
                if (e.target !== e.currentTarget) return
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  void handleSelectJob(job)
                }
              },
            },
            h(
              'div',
              { className: 'aml-job-item-top' },
              h('span', { className: `aml-dot aml-dot-${job.status === 'completed' ? 'done' : isException(job.status) ? 'error' : job.status === 'running' || job.status === 'queued' ? 'active' : 'pending'}` }),
              h('strong', { className: 'aml-job-title', title: job.title }, job.title),
              h(
                'button',
                {
                  type: 'button',
                  className: 'aml-job-item-del',
                  title: '删除作业',
                  'aria-label': `删除作业 ${job.title}`,
                  onClick: (e: { stopPropagation: () => void }) => {
                    e.stopPropagation()
                    setDeleteId(job.id)
                  },
                },
                '×',
              ),
            ),
            h(
              'div',
              { className: 'aml-job-item-meta', style: job.status === 'partial_failed' ? { flexDirection: 'column' } : undefined },
              h('span', null, statusLabel(job)),
              h('span', null, `${job.resourceId} · ${formatShortTime(job.submittedAt)}`),
            ),
          )
        }),
      ),
    ),

    // Main detail pane
    selectedJob
      ? h(
          'div',
          { className: 'aml-jobs-main' },
          renderPendingStopsBanner(),
          notice ? h('div', { className: 'aml-notice' }, notice, h('button', { type: 'button', className: 'aml-btn-link', onClick: () => setNotice(null) }, '×')) : null,
          h(
            'header',
            { className: 'aml-job-header' },
            h(
              'div',
              null,
              h('h2', { className: 'aml-h2' }, selectedJob.title),
              selectedJob.status === 'partial_failed' ? h('div', { className: 'aml-partial-summary' }, statusLabel(selectedJob)) : null,
              h(
                'div',
                { className: 'aml-muted' },
                `${selectedJob.id} · ${selectedJob.kind === 'workflow' ? '计算流程' : selectedJob.kind === 'custom' ? '自定义任务' : '单工具'} · ${selectedJob.resourceId} (${selectedJob.scheduler}) · 提交 ${formatShortTime(selectedJob.submittedAt)} · 最近观测 ${formatShortTime(selectedJob.lastObservedAt)}`,
              ),
            ),
            h(
              'div',
              { className: 'aml-job-actions' },
              h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: loadLogs }, loadingLogs ? '刷新中...' : '刷新日志'),
              !selectedJob.cancelRequestedAt && isJobInProgress(selectedJob)
                ? h('button', { type: 'button', className: 'aml-btn aml-btn-caution', onClick: () => void controlSelectedJob('cancel') }, '取消作业')
                : null,
              selectedJob.status === 'unknown' || selectedJob.nodes.some((node) => node.status === 'unknown')
                ? h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void controlSelectedJob('reconcile') },
                    selectedJob.cancelRequestedAt ? '查询停止状态' : '查询队列与退出记录 (不重提)')
                : null,
              !selectedJob.cancelRequestedAt && isException(selectedJob.status)
                ? h(
                    React.Fragment,
                    null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void controlSelectedJob('ack_error') }, '标记已处理'),
                    h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void handleAskAgentDiagnose(selectedJob, selectedNode) }, '交给 Agent 诊断修复'),
                  )
                : null,
              retryNode && hasLiveDependent(selectedJob, retryNode)
                ? h('span', { className: 'aml-muted' }, '下游仍依赖原作业号，请先核对下游状态。')
                : retryNode
                  ? h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void controlSelectedJob('retry', retryNode.nodeId) }, '重试该节点')
                  : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'aml-btn aml-btn-caution',
                  onClick: () => setDeleteId(selectedJob.id),
                },
                '删除作业',
              ),
            ),
          ),

          selectedJob.errorSummary
            ? h('div', { className: 'aml-alert-banner', 'data-status': selectedJob.status }, `异常说明：${selectedJob.errorSummary}`)
            : null,

          (() => {
            const disconnected = disconnectedResources(selectedJob)
            if (disconnected) {
              return h(
                'div',
                { className: 'aml-alert-banner' },
                `SSH 连接「${disconnected}」已断开，当前显示最近观测到的状态。请在「连接」页签重新连接。回执未知的节点需查询队列与退出记录。`,
              )
            }
            return null
          })(),

          // Workflow DAG status visualization
          dagGraphData
            ? h(
                'div',
                { className: 'aml-job-dag-box' },
                h(DagCanvas, {
                  key: selectedJob.id,
                  mode: 'job',
                  nodes: dagGraphData.nodes,
                  edges: dagGraphData.edges,
                  jobNodes: selectedJob.nodes,
                  selectedNodeId: selectedNode?.nodeId,
                  onSelectNode: (id: string) => setSelectedNodeId(id),
                }),
              )
            : null,

          // Selected node / single job details + logs + plot preview
          selectedNode
            ? h(
                'div',
                { className: 'aml-job-detail-grid' },
                h(
                  'section',
                  { className: 'aml-card' },
                  h(
                    'div',
                    { className: 'aml-card-head' },
                    h('strong', null, `${selectedNode.label} · 执行回执`),
                    h('span', { className: 'aml-tag' }, selectedNode.schedulerJobId ? `#${selectedNode.schedulerJobId}` : jobNodeStatusLabel[selectedNode.status]),
                  ),
                  h('div', { className: 'aml-kv' }, `工作目录: ${selectedNode.remoteDir || selectedNode.localDir}`),
                  h('div', { className: 'aml-kv' }, `状态: ${jobNodeStatusLabel[selectedNode.status]}${selectedNode.exitCode !== undefined && selectedNode.exitCode !== null ? ` (exit ${selectedNode.exitCode})` : ''}`),
                  h('div', { className: 'aml-subhead' }, '标准输出 (stdout 尾部)'),
                  h('pre', { className: 'aml-log-pre' }, logs?.stdout || '(暂无输出)'),
                  logs?.stderr ? h('div', { className: 'aml-subhead' }, '标准错误 (stderr)') : null,
                  logs?.stderr ? h('pre', { className: 'aml-log-pre is-err' }, logs.stderr) : null,
                ),
                h(
                  'section',
                  { className: 'aml-card' },
                  h('div', { className: 'aml-card-head' }, h('strong', null, '产物文件与科学曲线预览')),
                  logs && logs.files.length > 0
                    ? h(
                        'div',
                        { className: 'aml-file-list' },
                        logs.files.map((f) => {
                          const plottable = /\.(out|txt|csv|tsv|dat|log)$/i.test(f) && f !== 'stderr.log' && f !== 'stdout.log'
                          return h(
                            'div',
                            { key: f, className: 'aml-file-row' },
                            h('span', { className: 'aml-mono' }, f),
                            plottable
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'aml-btn-link',
                                    onClick: () => void loadPlot(clientApi.sampleJobPlot(selectedJob.id, f, selectedNode.nodeId)),
                                  },
                                  '预览曲线',
                                )
                              : null,
                          )
                        }),
                      )
                    : h('div', { className: 'aml-muted' }, '暂无输出文件'),
                  plotData && plotData.points.length > 0
                    ? h(SvgLineChart, { key: plotData.fileName, title: plotData.fileName, columns: plotData.columns, points: plotData.points })
                    : null,
                ),
              )
            : null,
        )
      : null,
    renderDeleteModal(),
  )
}
