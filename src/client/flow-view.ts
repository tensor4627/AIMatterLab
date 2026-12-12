import type { ParamSpec, WorkflowNode } from '../shared/types.ts'
import {
  ApiError,
  clientApi,
  refreshBootstrap,
  sendPromptToSession,
} from './api.ts'
import { DagCanvas } from './dag-canvas.ts'
import { selectRevisionJob } from './composer-pill-state.ts'
import { bindingTargets, maxPreviewChars, previewBoundFile, sourceChanges, type ParamValues } from './param-review.ts'
import { h, React, useClientStore, type ClientContext } from './runtime.ts'

export interface FlowViewProps {
  readonly ctx: ClientContext
  readonly sessionId: string
}

interface ParamEditorState {
  readonly workflowId: string
  readonly nodeId: string
  readonly fileId: string
  readonly label: string
  readonly relativePath: string
  readonly sha256: string
  readonly original: string
  readonly content: string
}

const nodeKey = (workflowId: string, nodeId: string): string => JSON.stringify([workflowId, nodeId])

interface ParamDraft {
  readonly updates: ParamValues
  readonly expectedValues: ParamValues
}

function ParamControl(props: {
  readonly param: ParamSpec
  readonly value: string | number | boolean
  readonly onChange: (val: string | number | boolean) => void
  readonly onAnnotate: () => void
}) {
  const { param, value } = props
  let inputEl: unknown
  if (param.type === 'boolean') {
    inputEl = h(
      'label',
      { className: 'aml-check-row' },
      h('input', {
        type: 'checkbox',
        checked: Boolean(value),
        onChange: (e: { target: HTMLInputElement }) => props.onChange(e.target.checked),
      }),
      h('span', null, Boolean(value) ? '启用' : '关闭'),
    )
  } else if (param.type === 'select' && param.options && param.options.length > 0) {
    inputEl = h(
      'select',
      {
        className: 'aml-input',
        'aria-label': param.label || param.key,
        value: String(value),
        onChange: (e: { target: HTMLSelectElement }) => props.onChange(e.target.value),
      },
      param.options.map((opt) => h('option', { key: opt, value: opt }, opt)),
    )
  } else {
    inputEl = h('input', {
      className: 'aml-input',
      'aria-label': param.label || param.key,
      type: param.type === 'number' ? 'number' : 'text',
      step: param.type === 'number' ? 'any' : undefined,
      value: String(value ?? ''),
      onChange: (e: { target: HTMLInputElement }) => {
        if (param.type === 'number') {
          const num = Number(e.target.value)
          props.onChange(e.target.value === '' || Number.isNaN(num) ? e.target.value : num)
        } else {
          props.onChange(e.target.value)
        }
      },
    })
  }

  return h(
    'div',
    { className: 'aml-param-field' },
    h(
      'div',
      { className: 'aml-param-head' },
      h('span', { className: 'aml-param-label', title: param.description || param.key }, param.label || param.key),
      h(
        'span',
        { className: 'aml-param-actions' },
        param.unit ? h('span', { className: 'aml-unit' }, param.unit) : null,
        param.modifiedBy === 'user' ? h('span', { className: 'aml-tag' }, '已手改') : null,
        h(
          'button',
          {
            type: 'button',
            className: 'aml-btn-link',
            title: '批注此参数并交由 Agent 修正',
            onClick: props.onAnnotate,
          },
          '批注',
        ),
      ),
    ),
    inputEl,
  )
}

function SourceDiff({ before, after }: { before: string; after: string }) {
  const { rows, note } = React.useMemo(() => sourceChanges(before, after), [before, after])
  return h('div', { className: 'aml-source-diff' },
    rows.map(({ kind, line, text }) => h('div', { className: 'aml-diff-row', key: kind + line, 'data-change': kind },
      h('span', null, `${kind === 'remove' ? '− 旧' : '+ 新'} ${line}`),
      h('code', null, text.length > 800 ? text.slice(0, 800) + '…（长行已截断）' : text || '（空行）'),
    )),
    note ? h('span', { className: 'aml-muted' }, note) : null,
  )
}

// Key each instance by workflow, node and saved file revision. Keystrokes only
// recompute the preview, never request a fresh disk read or change a draft.
function BoundFileDiff({ workflowId, node, file, drafts }: {
  workflowId: string; node: WorkflowNode; file: WorkflowNode['concreteFiles'][number]; drafts: ParamValues
}) {
  const [source, setSource] = React.useState<{ content: string } | { note: string }>({ note: '正在读取源文件…' })
  React.useEffect(() => {
    let current = true
    void clientApi.readConcreteFile(workflowId, node.id, file.id).then((out) => {
      if (!current) return
      if (file.sha256 && out.file.sha256 !== file.sha256) setSource({ note: '磁盘文件已变更，请先核对最新内容。' })
      else if (out.content.length > maxPreviewChars) setSource({ note: '文件过大，暂不逐行预览' })
      else setSource({ content: out.content })
    }).catch(() => { if (current) setSource({ note: '读取失败，可打开源文件核对。' }) })
    return () => { current = false }
  }, [workflowId, node.id, file.id, file.sha256])
  const preview = React.useMemo(() => {
    if ('note' in source) return source.note
    try {
      const after = previewBoundFile(source.content, file, node.concreteFiles, node.params, drafts)
      return h(SourceDiff, { before: source.content, after })
    } catch {
      return '无法预览，请核对文件格式和绑定规则。'
    }
  }, [source, file, node, drafts])
  return h('div', { className: 'aml-review-file' }, h('strong', null, file.relativePath), preview)
}

function ParamReview({ workflowId, node, changed, drafts }: {
  workflowId: string; node: WorkflowNode; changed: readonly ParamSpec[]; drafts: ParamValues
}) {
  const files = new Map<string, WorkflowNode['concreteFiles'][number]>()
  const rows = changed.map((p) => {
    const targets = bindingTargets(node.concreteFiles, p)
    for (const file of targets) files.set(file.absolutePath || file.relativePath, file)
    const target = targets.map((file) => file.relativePath).join('、') || (p.binding ? '未找到匹配的绑定文件' : '未绑定文件')
    return h('div', { className: 'aml-review-param', key: p.key },
      h('strong', { title: p.key }, p.label || p.key),
      h('del', null, JSON.stringify(p.value)),
      h('span', null, '→'),
      h('ins', null, JSON.stringify(drafts[p.key])),
      p.unit, h('span', { className: 'aml-muted' }, target),
    )
  })
  return h('details', { className: 'aml-change-review', open: true },
    h('summary', null, `待保存 · ${rows.length} 项参数 · ${files.size} 个绑定文件`),
    rows,
    Array.from(files.values(), (file) => h(BoundFileDiff, {
      key: JSON.stringify([workflowId, node.id, file.id, file.sha256]), workflowId, node, file, drafts,
    })),
  )
}

function NodeParamPanel(props: {
  readonly workflowId: string
  readonly layout: 'vertical' | 'horizontal'
  readonly node: WorkflowNode
  readonly drafts: ParamValues
  readonly onDraftChange: (param: ParamSpec, val: ParamSpec['value']) => void
  readonly onSaveParams: () => void
  readonly onOpenFile: (fileId: string) => void
  readonly onAnnotate: (scope: 'node' | 'param', paramKey?: string) => void
  readonly saving: boolean
}) {
  const [showTier2, setShowTier2] = React.useState(false)
  const tier1 = props.node.params.filter((p) => p.tier === 1)
  const tier2 = props.node.params.filter((p) => p.tier !== 1)
  const renderParams = (params: readonly ParamSpec[]) => h(
    'div',
    { className: props.layout === 'horizontal' ? 'aml-param-grid' : 'aml-param-stack' },
    params.map((p) => h(ParamControl, {
      key: p.key,
      param: p,
      value: Object.hasOwn(props.drafts, p.key) ? props.drafts[p.key] : p.value,
      onChange: (v: ParamSpec['value']) => props.onDraftChange(p, v),
      onAnnotate: () => props.onAnnotate('param', p.key),
    })),
  )
  const changed = props.node.params.filter(
    (p) => Object.hasOwn(props.drafts, p.key) && props.drafts[p.key] !== p.value,
  )
  const hasDirty = changed.length > 0

  return h(
    'section',
    { className: `aml-param-card aml-param-${props.layout}` },
    h(
      'header',
      { className: 'aml-param-card-header' },
      h(
        'div',
        null,
        h('div', { className: 'aml-param-title' }, props.node.label),
        h('div', { className: 'aml-muted' }, `${props.node.toolName || props.node.toolId} · ${props.node.resourceId}`),
      ),
      h(
        'div',
        { className: 'aml-param-header-btns' },
        props.node.concreteFiles.map((cf) =>
          h(
            'button',
            {
              key: cf.id,
              type: 'button',
              className: 'aml-btn aml-btn-ghost',
              title: cf.absolutePath,
              onClick: () => props.onOpenFile(cf.id),
            },
            `源文件: ${cf.relativePath}`,
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'aml-btn aml-btn-ghost',
            onClick: () => props.onAnnotate('node'),
          },
          '批注节点',
        ),
        h(
          'button',
          {
            type: 'button',
            className: `aml-btn ${hasDirty ? 'aml-btn-primary' : 'aml-btn-ghost'}`,
            disabled: props.saving || !hasDirty,
            onClick: props.onSaveParams,
          },
          props.saving ? '同步中...' : '保存并同步文件',
        ),
      ),
    ),
    hasDirty ? h(ParamReview, { workflowId: props.workflowId, node: props.node, changed, drafts: props.drafts }) : null,
    tier1.length > 0 ? renderParams(tier1) : h('div', { className: 'aml-muted' }, '暂无一级参数'),
    tier2.length > 0
      ? h(
          'div',
          { className: 'aml-tier2-box' },
          h(
            'button',
            {
              type: 'button',
              className: 'aml-tier2-toggle',
              'aria-expanded': showTier2,
              onClick: () => setShowTier2((v) => !v),
            },
            `${showTier2 ? '▾ 收起' : '▸ 展开'}二级参数 (${tier2.length})`,
          ),
          showTier2 ? renderParams(tier2) : null,
        )
      : null,
  )
}

export function FlowView({ ctx, sessionId }: FlowViewProps) {
  const snap = useClientStore(sessionId)
  const [selectedWfId, setSelectedWfId] = React.useState<string>('')
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('')
  const [layoutOverride, setCollapsed] = React.useState<boolean | undefined>(undefined)
  const collapsed = layoutOverride ?? snap.settings?.defaultFlowLayout === 'overview'
  const [submitting, setSubmitting] = React.useState(false)
  const [savingAnnotation, setSavingAnnotation] = React.useState(false)
  const fileRequest = React.useRef(0)
  const [draftsByNode, setDraftsByNode] = React.useState<Record<string, ParamDraft>>({})
  const [savingNodes, setSavingNodes] = React.useState<ReadonlySet<string>>(() => new Set())
  const [openFileEditor, setFileEditor] = React.useState<ParamEditorState | null>(null)
  const [openAnnotationDraft, setAnnotationDraft] = React.useState<{
    workflowId: string
    scope: 'workflow' | 'node' | 'param'
    nodeId?: string
    paramKey?: string
    text: string
  } | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [conflict, setConflict] = React.useState<{ workflowId: string; nodeId: string } | null>(null)

  const sessionWorkflows = React.useMemo(
    () => snap.workflows.filter((w) => w.sessionId === sessionId),
    [snap.workflows, sessionId],
  )
  const activeWf = React.useMemo(
    () => sessionWorkflows.find((w) => w.id === selectedWfId) ?? sessionWorkflows[0] ?? null,
    [sessionWorkflows, selectedWfId],
  )
  const submitted = React.useMemo(() => activeWf ? selectRevisionJob(activeWf, snap.jobs) : undefined, [activeWf, snap.jobs])
  const fileEditor = openFileEditor?.workflowId === activeWf?.id ? openFileEditor : null
  const annotationDraft = openAnnotationDraft?.workflowId === activeWf?.id ? openAnnotationDraft : null
  const conflictNodeId = conflict?.workflowId === activeWf?.id ? conflict?.nodeId : undefined

  React.useEffect(() => {
    if (!activeWf) return
    if (!activeWf.nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(activeWf.nodes[0]?.id ?? '')
    }
  }, [activeWf, selectedNodeId])

  const annotationCounts = React.useMemo(() => {
    const counts: Record<string, number> = Object.create(null)
    for (const ann of activeWf?.annotations ?? []) {
      if (ann.status !== 'resolved' && ann.nodeId) {
        counts[ann.nodeId] = (counts[ann.nodeId] ?? 0) + 1
      }
    }
    return counts
  }, [activeWf])

  const selectedNode = activeWf?.nodes.find((n) => n.id === selectedNodeId) ?? activeWf?.nodes[0] ?? null

  const showError = (err: unknown) => setNotice(err instanceof Error ? err.message : String(err))
  const showSaveError = (err: unknown, workflowId: string, nodeId: string) => {
    if (err instanceof ApiError && (err.status === 409 || err.code === 'FILE_CONFLICT')) {
      setConflict({ workflowId, nodeId })
      setNotice(`保存冲突：${err.message}`)
    } else showError(err)
  }

  const updateDraft = (key: string, { key: param, value: original }: ParamSpec, value: ParamSpec['value']) => {
    setDraftsByNode((drafts) => {
      const updates = { ...drafts[key]?.updates, [param]: value }
      const expectedValues = { [param]: original, ...drafts[key]?.expectedValues }
      if (value === original && !savingNodes.has(key)) {
        delete updates[param]
        delete expectedValues[param]
      }
      return { ...drafts, [key]: { updates, expectedValues } }
    })
  }

  const handleSaveNodeParams = async (nodeId: string) => {
    if (!activeWf) return
    const workflowId = activeWf.id
    const key = nodeKey(workflowId, nodeId)
    const draft = draftsByNode[key]
    if (!draft || savingNodes.has(key) || !Object.keys(draft.updates).length) return
    setSavingNodes((saving) => new Set(saving).add(key))
    setNotice(null)
    setConflict(null)
    try {
      await clientApi.updateParams(workflowId, nodeId, draft.updates, draft.expectedValues)
      setDraftsByNode((drafts) => {
        const current = drafts[key]
        if (!current) return drafts
        const updates = { ...current.updates }
        const expectedValues = { ...current.expectedValues }
        for (const [param, saved] of Object.entries(draft.updates)) {
          if (updates[param] !== saved) expectedValues[param] = saved
          else {
            delete updates[param]
            delete expectedValues[param]
          }
        }
        return { ...drafts, [key]: { updates, expectedValues } }
      })
      setNotice('参数已保存并同步至确定形式文件')
    } catch (err) {
      showSaveError(err, workflowId, nodeId)
    } finally {
      setSavingNodes((saving) => {
        const next = new Set(saving)
        next.delete(key)
        return next
      })
    }
  }

  const handleReloadFromDisk = async (nodeId: string) => {
    if (!activeWf) return
    const workflowId = activeWf.id
    const key = nodeKey(workflowId, nodeId)
    await clientApi.syncFromDisk(workflowId, nodeId)
    if (fileEditor && fileEditor.nodeId === nodeId) {
      const out = await clientApi.readConcreteFile(workflowId, nodeId, fileEditor.fileId)
      setFileEditor((current) => current === fileEditor ? { ...fileEditor, sha256: out.file.sha256, original: out.content, content: out.content } : current)
    } else {
      setDraftsByNode((drafts) => {
        if (drafts[key] !== draftsByNode[key]) return drafts
        const next = { ...drafts }
        delete next[key]
        return next
      })
    }
    setConflict((current) => current?.workflowId === workflowId && current.nodeId === nodeId ? null : current)
    setNotice('已从磁盘重新加载最新确定形式文件与参数')
  }

  const handleOpenFile = async (nodeId: string, fileId: string) => {
    if (!activeWf) return
    const request = ++fileRequest.current
    try {
      const out = await clientApi.readConcreteFile(activeWf.id, nodeId, fileId)
      if (request !== fileRequest.current) return
      setNotice(null)
      setConflict(null)
      setFileEditor({
        workflowId: activeWf.id,
        nodeId,
        fileId,
        label: out.file.label,
        relativePath: out.file.relativePath,
        sha256: out.file.sha256,
        original: out.content,
        content: out.content,
      })
    } catch (err) {
      if (request === fileRequest.current) showError(err)
    }
  }

  const handleSaveFile = async () => {
    if (!fileEditor) return
    try {
      await clientApi.saveConcreteFile(
        fileEditor.workflowId,
        fileEditor.nodeId,
        fileEditor.fileId,
        fileEditor.content,
        fileEditor.sha256,
      )
      setConflict(null)
      setFileEditor((current) => current === fileEditor ? null : current)
      setNotice('确定形式源文件已保存并反向同步到参数面板')
    } catch (err) {
      showSaveError(err, fileEditor.workflowId, fileEditor.nodeId)
    }
  }

  const handleSubmitAnnotation = async () => {
    if (!activeWf || !annotationDraft || !annotationDraft.text.trim() || savingAnnotation) return
    setSavingAnnotation(true)
    const targetText = annotationDraft.text.trim()
    const { annotation } = await clientApi.addAnnotation({
      workflowId: activeWf.id,
      scope: annotationDraft.scope,
      nodeId: annotationDraft.nodeId,
      paramKey: annotationDraft.paramKey,
      text: targetText,
      status: 'open',
    })
    const nodeLabel = activeWf.nodes.find((n) => n.id === annotationDraft.nodeId)?.label
    const prefix = annotationDraft.scope === 'workflow'
      ? `【流程修改意见 · ${activeWf.title} (${activeWf.id})】`
      : annotationDraft.scope === 'node'
        ? `【节点修改意见 · ${activeWf.title} / ${nodeLabel || annotationDraft.nodeId}】`
        : `【参数修改意见 · ${activeWf.title} / ${nodeLabel || annotationDraft.nodeId} / ${annotationDraft.paramKey}】`
    const issue = await sendPromptToSession(
      ctx,
      sessionId,
      `${prefix}\n${targetText}\n\n请先调用 aimlab_workflow(action="get", workflowId="${activeWf.id}") 查看当前配置与批注，再通过 upsert 更新流程与确定形式文件（设置 resolveAnnotations=true）。`,
    )
    setAnnotationDraft((current) => current === annotationDraft ? null : current)
    if (issue) {
      setNotice(`批注已保存。${issue}`)
      return
    }
    try {
      await clientApi.markAnnotationSent(activeWf.id, annotation.id)
      setNotice('批注已保存并发送给当前会话 Agent 修订')
    } catch {
      setNotice('批注已保存并发送给 Agent，但发送状态未能同步，请勿重复发送。')
    }
  }

  const handleSubmitWorkflowJob = async () => {
    if (!activeWf || submitting) return
    setSubmitting(true)
    setNotice(null)
    try {
      const res = await clientApi.submitJob({ sessionId, kind: 'workflow', workflowId: activeWf.id })
      setNotice(`作业 ${res.job.title} (${res.job.id}) 已记录，可在「作业」页签查看提交回执与进度`)
    } catch (err) {
      showError(err)
    } finally {
      setSubmitting(false)
    }
  }

  if (!activeWf) {
    return h(
      'div',
      { className: 'aml-empty-state' },
      h('h3', null, '当前会话暂无计算流程'),
      h('p', { className: 'aml-muted' }, '在下方对话栏描述你的科学计算目标，Agent 会自动倒推工具链、配置参数并生成确定形式文件。'),
      h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void refreshBootstrap(sessionId) }, '刷新'),
    )
  }

  const renderNodeParams = (node: WorkflowNode, layout: 'horizontal' | 'vertical') => {
    const key = nodeKey(activeWf.id, node.id)
    return h(NodeParamPanel, {
      key,
      workflowId: activeWf.id,
      layout,
      node,
      drafts: draftsByNode[key]?.updates ?? {},
      onDraftChange: (param: ParamSpec, value: ParamSpec['value']) => updateDraft(key, param, value),
      onSaveParams: () => void handleSaveNodeParams(node.id),
      onOpenFile: (fileId: string) => void handleOpenFile(node.id, fileId),
      onAnnotate: (scope: 'node' | 'param', paramKey?: string) =>
        setAnnotationDraft({ workflowId: activeWf.id, scope, nodeId: node.id, paramKey, text: '' }),
      saving: savingNodes.has(key),
    })
  }

  const submitButton = h('button', {
    type: 'button', className: 'aml-btn aml-btn-primary', disabled: submitting, onClick: () => void handleSubmitWorkflowJob(),
  }, submitting ? '提交中…' : '提交运行')
  const noticeBar = notice ? h(
    'div', { className: 'aml-notice', role: 'status' },
    h('span', null, notice),
    h('span', { className: 'aml-overview-actions' },
      conflictNodeId ? h('button', {
        type: 'button', className: 'aml-btn aml-btn-primary',
        onClick: () => void handleReloadFromDisk(conflictNodeId).catch(showError),
      }, '重新加载磁盘最新内容') : null,
      h('button', { type: 'button', className: 'aml-btn-link', onClick: () => { setNotice(null); setConflict(null) } }, '×'),
    ),
  ) : null

  return h(
    'div',
    { className: 'aml-flow-shell' },
    // Leftmost column: top-to-bottom workflow nodes
    h(
      'aside',
      { className: 'aml-rail' },
      h(
        'div',
        { className: 'aml-rail-header' },
        sessionWorkflows.length > 1
          ? h(
              'select',
              {
                className: 'aml-input',
                value: activeWf.id,
                onChange: (e: { target: HTMLSelectElement }) => setSelectedWfId(e.target.value),
              },
              sessionWorkflows.map((w) => h('option', { key: w.id, value: w.id }, `${w.title} (v${w.revision})`)),
            )
          : h('div', { className: 'aml-rail-title' }, activeWf.title),
        h('div', { className: 'aml-muted' }, `修订 v${activeWf.revision} · ${activeWf.nodes.length} 节点`),
        submitted ? h('div', { className: 'aml-muted', title: '节点底色对应当前修订最近一次提交，不含未保存的草稿' }, `作业 ${submitted.id}`) : null,
      ),
      h(
        'div',
        { className: 'aml-rail-list' },
        activeWf.nodes.map((node, i) => {
          const active = node.id === selectedNode?.id
          const annCount = annotationCounts[node.id] ?? 0
          return h(
            'button',
            {
              key: node.id,
              type: 'button',
              'aria-current': active ? 'step' : undefined,
              title: node.label,
              className: `aml-rail-item${active ? ' is-selected' : ''}`,
              onClick: () => setSelectedNodeId(node.id),
            },
            h('span', { className: 'aml-rail-index' }, `${i + 1}`),
            h('span', { className: 'aml-rail-text' }, node.label),
            annCount > 0 ? h('span', { className: 'aml-badge' }, String(annCount)) : null,
          )
        }),
      ),
    ),

    // Center + Right area
    h(
      'div',
      { className: `aml-flow-main${collapsed ? ' is-collapsed' : ''}` },
      !fileEditor && !annotationDraft ? noticeBar : null,
      collapsed
        ? h(
            React.Fragment,
            null,
            h(DagCanvas, {
              mode: 'mini',
              jobNodes: submitted?.nodes,
              nodes: activeWf.nodes,
              edges: activeWf.edges,
              selectedNodeId: selectedNode?.id,
              onSelectNode: (id: string) => setSelectedNodeId(id),
              annotationCounts,
              onToggleCollapse: () => setCollapsed(false),
            }),
            h(
              'div',
              { className: 'aml-flow-overview-scroll' },
              h(
                'div',
                { className: 'aml-overview-bar' },
                h('span', { className: 'aml-muted' }, '全部节点参数总览（横向排布 · 可直改或索引源文件）'),
                h(
                  'div',
                  { className: 'aml-overview-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'aml-btn aml-btn-ghost',
                      onClick: () => setAnnotationDraft({ workflowId: activeWf.id, scope: 'workflow', text: '' }),
                    },
                    '整体流程批注',
                  ),
                  submitButton,
                ),
              ),
              activeWf.nodes.map((node) => renderNodeParams(node, 'horizontal')),
            ),
          )
        : h(
            'div',
            { className: 'aml-flow-split' },
            h(
              'div',
              { className: 'aml-flow-canvas-pane' },
              h(DagCanvas, {
                key: activeWf.id,
                mode: 'flow',
                jobNodes: submitted?.nodes,
                nodes: activeWf.nodes,
                edges: activeWf.edges,
                selectedNodeId: selectedNode?.id,
                onSelectNode: (id: string) => setSelectedNodeId(id),
                annotationCounts,
                onToggleCollapse: () => setCollapsed(true),
                headerActions: h(
                  React.Fragment,
                  null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'aml-btn aml-btn-ghost',
                      onClick: () => setAnnotationDraft({ workflowId: activeWf.id, scope: 'workflow', text: '' }),
                    },
                    '整体流程批注',
                  ),
                  submitButton,
                ),
              }),
            ),
            h(
              'aside',
              { className: 'aml-flow-param-pane' },
              selectedNode ? renderNodeParams(selectedNode, 'vertical') : null,
            ),
          ),
    ),

    // Concrete file direct editor modal
    fileEditor
      ? h(
          'div',
          { className: 'aml-modal-backdrop', onClick: () => setFileEditor(null) },
          h(
            'div',
            { className: 'aml-modal', onClick: (e: Event) => e.stopPropagation() },
            h(
              'div',
              { className: 'aml-modal-head' },
              h('strong', null, `确定形式源文件 · ${fileEditor.relativePath}`),
              h('span', { className: 'aml-muted' }, `SHA ${fileEditor.sha256.slice(0, 8)}`),
            ),
            noticeBar,
            h('textarea', {
              className: 'aml-code-editor',
              value: fileEditor.content,
              spellCheck: false,
              onChange: (e: { target: HTMLTextAreaElement }) =>
                setFileEditor({ ...fileEditor, content: e.target.value }),
            }),
            fileEditor.original !== fileEditor.content ? h('details', { className: 'aml-change-review', open: true },
              h('summary', null, `待保存的改动 · ${fileEditor.relativePath}`),
              h(SourceDiff, { before: fileEditor.original, after: fileEditor.content }),
            ) : null,
            h(
              'div',
              { className: 'aml-modal-foot' },
              h('span', { className: 'aml-muted' }, '保存后将自动把改动反向同步至对应一/二级参数面板'),
              h(
                'div',
                { className: 'aml-modal-btns' },
                h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => setFileEditor(null) }, '取消'),
                h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void handleSaveFile() }, '确认保存并同步'),
              ),
            ),
          ),
        )
      : null,

    // Annotation modal
    annotationDraft
      ? h(
          'div',
          { className: 'aml-modal-backdrop', onClick: () => setAnnotationDraft(null) },
          h(
            'div',
            { className: 'aml-modal aml-modal-sm', onClick: (e: Event) => e.stopPropagation() },
            h(
              'div',
              { className: 'aml-modal-head' },
              h(
                'strong',
                null,
                annotationDraft.scope === 'workflow'
                  ? '对整体计算流程提出修改意见'
                  : annotationDraft.scope === 'node'
                    ? `对节点「${activeWf.nodes.find((n) => n.id === annotationDraft.nodeId)?.label || annotationDraft.nodeId}」添加批注`
                    : `对参数「${annotationDraft.paramKey}」添加批注`,
              ),
            ),
            noticeBar,
            h('textarea', {
              className: 'aml-textarea',
              rows: 4,
              placeholder: '输入希望 Agent 如何调整参数、更换工具或增删节点...',
              value: annotationDraft.text,
              onChange: (e: { target: HTMLTextAreaElement }) =>
                setAnnotationDraft({ ...annotationDraft, text: e.target.value }),
            }),
            h(
              'div',
              { className: 'aml-modal-foot' },
              h('span', { className: 'aml-muted' }, '启用 AIMatterLab 时会同时发送给 Agent。'),
              h(
                'div',
                { className: 'aml-modal-btns' },
                h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => setAnnotationDraft(null) }, '取消'),
                h('button', {
                  type: 'button', className: 'aml-btn aml-btn-primary',
                  disabled: savingAnnotation || !annotationDraft.text.trim(),
                  onClick: () => void handleSubmitAnnotation().catch(showError).finally(() => setSavingAnnotation(false)),
                }, savingAnnotation ? '保存中…' : '保存批注'),
              ),
            ),
          ),
        )
      : null,
  )
}
