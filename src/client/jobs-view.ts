import type { JobNodeState, JobRecord, WorkflowEdge, WorkflowNode } from '../shared/types.ts'
import {
  clientApi,
  getStoreSnapshot,
  refreshBootstrap,
  sendPromptToSession,
  subscribeStore,
} from './api.ts'
import { DagCanvas } from './dag-canvas.ts'
import { formatShortTime, h, React, type ClientContext } from './runtime.ts'

export interface JobsViewProps {
  readonly ctx: ClientContext
  readonly sessionId: string
}

function SvgLineChart(props: {
  readonly title: string
  readonly columns: readonly string[]
  readonly points: ReadonlyArray<readonly number[]>
}) {
  const [colIdx, setColIdx] = React.useState(() => (props.columns.length > 1 ? 1 : 0))
  const w = 520
  const ht = 160
  const pad = 24
  const xs = props.points.map((r) => r[0] ?? 0)
  const ys = props.points.map((r) => r[colIdx] ?? r[0] ?? 0)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const dx = maxX - minX || 1
  const dy = maxY - minY || 1

  const path = props.points
    .map((_, i) => {
      const px = pad + ((xs[i] - minX) / dx) * (w - pad * 2)
      const py = ht - pad - ((ys[i] - minY) / dy) * (ht - pad * 2)
      return `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`
    })
    .join(' ')

  return h(
    'div',
    { className: 'aml-chart-card' },
    h(
      'div',
      { className: 'aml-chart-head' },
      h('strong', null, `${props.title} (${props.points.length} 点抽样)`),
      props.columns.length > 1
        ? h(
            'select',
            {
              className: 'aml-input aml-input-sm',
              value: String(colIdx),
              onChange: (e: { target: HTMLSelectElement }) => setColIdx(Number(e.target.value)),
            },
            props.columns.map((c, idx) => (idx === 0 ? null : h('option', { key: c, value: String(idx) }, c))),
          )
        : null,
    ),
    h(
      'svg',
      { className: 'aml-chart-svg', viewBox: `0 0 ${w} ${ht}` },
      h('line', { x1: pad, y1: ht - pad, x2: w - pad, y2: ht - pad, stroke: 'currentColor', opacity: 0.2 }),
      h('line', { x1: pad, y1: pad, x2: pad, y2: ht - pad, stroke: 'currentColor', opacity: 0.2 }),
      h('path', { d: path, fill: 'none', stroke: 'var(--aml-accent, #2563eb)', strokeWidth: 2 }),
      h('text', { x: pad, y: 14, fontSize: 10, fill: 'currentColor', opacity: 0.7 }, `max ${maxY.toPrecision(4)}`),
      h('text', { x: pad, y: ht - 6, fontSize: 10, fill: 'currentColor', opacity: 0.7 }, `min ${minY.toPrecision(4)}`),
    ),
  )
}

function isJobInProgress(job: JobRecord): boolean {
  const activeStates = new Set(['pending', 'submitting', 'queued', 'running', 'unknown'])
  if (activeStates.has(job.status)) return true
  return job.nodes.some((n) => activeStates.has(n.status))
}

function statusLabel(job: JobRecord): string {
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

export function JobsView({ ctx, sessionId }: JobsViewProps) {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  const [selectedJobId, setSelectedJobId] = React.useState<string>('')
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('')
  const [logs, setLogs] = React.useState<{ stdout: string; stderr: string; files: string[] } | null>(null)
  const [loadingLogs, setLoadingLogs] = React.useState(false)
  const [plotData, setPlotData] = React.useState<{ fileName: string; columns: string[]; points: number[][] } | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = React.useState<JobRecord | null>(null)
  const [deleting, setDeleting] = React.useState(false)

  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot()), sessionId), [sessionId])

  const selectedJob = React.useMemo(
    () => snap.jobs.find((j) => j.id === selectedJobId) ?? snap.jobs[0] ?? null,
    [snap.jobs, selectedJobId],
  )

  const selectedGraphNode = selectedJob?.nodes.find((node) => node.nodeId === selectedNodeId)
  const selectedNode = selectedGraphNode ?? selectedJob?.nodes[0] ?? null
  const retryNode = selectedGraphNode
    ? selectedGraphNode.status === 'failed' ? selectedGraphNode : undefined
    : selectedJob?.nodes.find((node) => node.status === 'failed')
  const hasUnknown = selectedJob?.status === 'unknown' || selectedJob?.nodes.some((node) => node.status === 'unknown')

  const linkedWorkflow = React.useMemo(() => {
    if (!selectedJob?.workflowId) return null
    return snap.workflows.find((w) => w.id === selectedJob.workflowId) ?? null
  }, [snap.workflows, selectedJob])

  const loadLogs = async (jobId: string, nodeId?: string) => {
    setLoadingLogs(true)
    try {
      const tail = getStoreSnapshot().settings?.logTailLines ?? 200
      const res = await clientApi.inspectJobLogs(jobId, nodeId, tail)
      setLogs(res)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingLogs(false)
    }
  }

  React.useEffect(() => {
    if (!selectedJob) return
    setPlotData(null)
    void loadLogs(selectedJob.id, selectedNode?.nodeId)
  }, [selectedJob?.id, selectedNode?.nodeId])

  const handleSelectJob = async (job: JobRecord) => {
    setSelectedJobId(job.id)
    setSelectedNodeId('')
    if (job.needsAttention && !job.lastViewedAt) {
      await clientApi.markJobViewed(job.id).catch(() => {})
    }
  }

  const handleJobControl = async (jobId: string, action: 'cancel' | 'ack_error' | 'retry' | 'reconcile', nodeId?: string) => {
    setNotice(null)
    try {
      await clientApi.controlJob(jobId, action, nodeId)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    }
  }

  const handleAskAgentDiagnose = async (job: JobRecord, node?: JobNodeState | null) => {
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
    const wfNodes: WorkflowNode[] = selectedJob.nodes.map((jn) => {
      const wfNode = linkedWorkflow?.nodes.find((wn) => wn.id === jn.nodeId)
      return {
        id: jn.nodeId,
        label: jn.label,
        toolId: jn.toolId,
        toolName: wfNode?.toolName || jn.toolId,
        resourceId: jn.resourceId,
        command: wfNode?.command || '',
        inputs: wfNode?.inputs ?? [],
        outputs: wfNode?.outputs ?? [],
        params: jn.paramsSnapshot,
        concreteFiles: jn.concreteFiles,
        status: 'ready',
      }
    })
    const wfEdges: WorkflowEdge[] = linkedWorkflow
      ? [...linkedWorkflow.edges]
      : wfNodes.slice(1).map((n, idx) => ({
          id: `e-${idx}`,
          fromNodeId: wfNodes[idx].id,
          fromPort: 'out',
          toNodeId: n.id,
          toPort: 'in',
        }))
    return { nodes: wfNodes, edges: wfEdges }
  }, [selectedJob, linkedWorkflow])

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return
    const target = deleteTarget
    setDeleting(true)
    try {
      const res = await clientApi.deleteJob(target.id)
      setDeleteTarget(null)
      if (selectedJobId === target.id) {
        setSelectedJobId('')
        setSelectedNodeId('')
        setLogs(null)
        setPlotData(null)
      }
      setNotice(
        res.backgroundStopQueued
          ? `已删除作业「${target.title}」，后台任务正在从作业系统中彻底停止当前及后续步骤。`
          : `已删除作业记录「${target.title}」。`,
      )
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
      setDeleteTarget(null)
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

  const renderDeleteModal = () => {
    if (!deleteTarget) return null
    const active = isJobInProgress(deleteTarget)
    const activeStates = new Set(['pending', 'submitting', 'queued', 'running', 'unknown'])
    const activeNodeCount = deleteTarget.nodes.filter((n) => activeStates.has(n.status)).length
    const resRec = snap.resources.find((r) => r.id === deleteTarget.resourceId)
    const sshDisconnected = resRec?.kind === 'ssh' && snap.sshStatuses[deleteTarget.resourceId]?.state !== 'connected'
    return h(
      'div',
      {
        className: 'aml-modal-backdrop',
        onClick: () => { if (!deleting) setDeleteTarget(null) },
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
            { type: 'button', className: 'aml-btn-link', disabled: deleting, onClick: () => setDeleteTarget(null) },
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
              sshDisconnected
                ? h(
                    'div',
                    { style: { marginTop: '6px', fontWeight: 600 } },
                    '注意：目标 SSH 连接当前已断开，后台停止任务会持久化保存并在「连接」重新登录后自动完成停机。',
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
              { type: 'button', className: 'aml-btn aml-btn-ghost', disabled: deleting, onClick: () => setDeleteTarget(null) },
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
          const isAlert = job.needsAttention && (job.status === 'failed' || job.status === 'unknown')
          const isUnreadDone = job.needsAttention && job.status === 'completed'
          return h(
            'div',
            {
              key: job.id,
              role: 'button',
              tabIndex: 0,
              className: `aml-job-item${active ? ' is-selected' : ''}${isAlert ? ' is-alert' : isUnreadDone ? ' is-unread' : ''}`,
              onClick: () => void handleSelectJob(job),
              onKeyDown: (e: { key: string; preventDefault: () => void }) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  void handleSelectJob(job)
                }
              },
            },
            h(
              'div',
              { className: 'aml-job-item-top' },
              h('span', { className: `aml-dot aml-dot-${job.status === 'completed' ? 'done' : job.status === 'failed' || job.status === 'unknown' ? 'error' : job.status === 'running' || job.status === 'queued' ? 'active' : 'pending'}` }),
              h('strong', { className: 'aml-job-title' }, job.title),
              h(
                'button',
                {
                  type: 'button',
                  className: 'aml-job-item-del',
                  title: '删除作业',
                  'aria-label': `删除作业 ${job.title}`,
                  onClick: (e: { stopPropagation: () => void }) => {
                    e.stopPropagation()
                    setDeleteTarget(job)
                  },
                },
                '×',
              ),
            ),
            h(
              'div',
              { className: 'aml-job-item-meta' },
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
              h(
                'div',
                { className: 'aml-muted' },
                `ID: ${selectedJob.id} · 类型: ${selectedJob.kind} · 资源: ${selectedJob.resourceId} (${selectedJob.scheduler}) · 提交于 ${formatShortTime(selectedJob.submittedAt)} · 最近观测 ${formatShortTime(selectedJob.lastObservedAt)}`,
              ),
            ),
            h(
              'div',
              { className: 'aml-job-actions' },
              h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void loadLogs(selectedJob.id, selectedNode?.nodeId) }, loadingLogs ? '刷新中...' : '刷新日志'),
              (selectedJob.status === 'running' || selectedJob.status === 'queued' || selectedJob.status === 'submitting')
                ? h('button', { type: 'button', className: 'aml-btn aml-btn-danger', onClick: () => void handleJobControl(selectedJob.id, 'cancel') }, '取消作业')
                : null,
              hasUnknown
                ? h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void handleJobControl(selectedJob.id, 'reconcile') }, '查询队列与退出记录 (不重提)')
                : null,
              (selectedJob.status === 'failed' || selectedJob.status === 'unknown')
                ? h(
                    React.Fragment,
                    null,
                    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void handleJobControl(selectedJob.id, 'ack_error') }, '标记已处理'),
                    h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void handleAskAgentDiagnose(selectedJob, selectedNode) }, '交给 Agent 诊断修复'),
                  )
                : null,
              retryNode
                ? h('button', {
                    type: 'button',
                    className: 'aml-btn aml-btn-ghost',
                    onClick: () => void handleJobControl(selectedJob.id, 'retry', retryNode.nodeId),
                  }, `重试节点「${retryNode.label}」`)
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: `aml-btn ${isJobInProgress(selectedJob) ? 'aml-btn-danger' : 'aml-btn-ghost'}`,
                  onClick: () => setDeleteTarget(selectedJob),
                },
                '删除作业',
              ),
            ),
          ),

          selectedJob.errorSummary
            ? h('div', { className: 'aml-alert-banner' }, `异常说明：${selectedJob.errorSummary}`)
            : null,

          (() => {
            const resRec = snap.resources.find((r) => r.id === selectedJob.resourceId)
            const sshState = snap.sshStatuses[selectedJob.resourceId]?.state
            const needsSync =
              selectedJob.status === 'running' ||
              selectedJob.status === 'queued' ||
              selectedJob.status === 'submitting' ||
              selectedJob.status === 'pending' ||
              selectedJob.status === 'unknown'
            if (resRec?.kind === 'ssh' && sshState !== 'connected' && needsSync) {
              return h(
                'div',
                { className: 'aml-alert-banner' },
                `SSH 连接「${resRec.name}」当前已断开，保留最近观测时间 ${formatShortTime(selectedJob.lastObservedAt)}；请前往「连接」页签重新 2FA 登录后自动补齐状态。`,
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
                    h('span', { className: 'aml-tag' }, selectedNode.schedulerJobId ? `#${selectedNode.schedulerJobId}` : selectedNode.status),
                  ),
                  h('div', { className: 'aml-kv' }, `工作目录: ${selectedNode.remoteDir || selectedNode.localDir}`),
                  h('div', { className: 'aml-kv' }, `状态: ${selectedNode.status}${selectedNode.exitCode !== undefined && selectedNode.exitCode !== null ? ` (exit ${selectedNode.exitCode})` : ''}`),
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
                                    onClick: () =>
                                      void clientApi.sampleJobPlot(selectedJob.id, f, selectedNode.nodeId)
                                        .then(setPlotData)
                                        .catch((e) => setNotice(e instanceof Error ? e.message : String(e))),
                                  },
                                  '预览曲线',
                                )
                              : null,
                          )
                        }),
                      )
                    : h('div', { className: 'aml-muted' }, '暂无输出文件'),
                  plotData && plotData.points.length > 0
                    ? h(SvgLineChart, { title: plotData.fileName, columns: plotData.columns, points: plotData.points })
                    : null,
                ),
              )
            : null,
        )
      : null,
    renderDeleteModal(),
  )
}
