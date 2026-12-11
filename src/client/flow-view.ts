import type { ParamSpec, WorkflowNode, WorkflowRecord } from '../shared/types.ts'
import {
  ApiError,
  clientApi,
  getStoreSnapshot,
  refreshBootstrap,
  sendPromptToSession,
  subscribeStore,
} from './api.ts'
import { DagCanvas } from './dag-canvas.ts'
import { h, React, type ClientContext } from './runtime.ts'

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
  readonly content: string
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
        value: String(value),
        onChange: (e: { target: HTMLSelectElement }) => props.onChange(e.target.value),
      },
      param.options.map((opt) => h('option', { key: opt, value: opt }, opt)),
    )
  } else {
    inputEl = h('input', {
      className: 'aml-input',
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

function NodeParamPanel(props: {
  readonly layout: 'vertical' | 'horizontal'
  readonly workflow: WorkflowRecord
  readonly node: WorkflowNode
  readonly drafts: Readonly<Record<string, string | number | boolean>>
  readonly onDraftChange: (key: string, val: string | number | boolean) => void
  readonly onSaveParams: () => void
  readonly onOpenFile: (fileId: string) => void
  readonly onAnnotate: (scope: 'node' | 'param', paramKey?: string) => void
  readonly saving: boolean
}) {
  const [showTier2, setShowTier2] = React.useState(false)
  const tier1 = props.node.params.filter((p) => p.tier === 1)
  const tier2 = props.node.params.filter((p) => p.tier !== 1)
  const hasDirty = props.node.params.some(
    (p) => Object.hasOwn(props.drafts, p.key) && props.drafts[p.key] !== p.value,
  )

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
    tier1.length > 0
      ? h(
          'div',
          { className: props.layout === 'horizontal' ? 'aml-param-grid' : 'aml-param-stack' },
          tier1.map((p) =>
            h(ParamControl, {
              key: p.key,
              param: p,
              value: Object.hasOwn(props.drafts, p.key) ? props.drafts[p.key] : p.value,
              onChange: (v: string | number | boolean) => props.onDraftChange(p.key, v),
              onAnnotate: () => props.onAnnotate('param', p.key),
            }),
          ),
        )
      : h('div', { className: 'aml-muted' }, '暂无一级参数'),
    tier2.length > 0
      ? h(
          'div',
          { className: 'aml-tier2-box' },
          h(
            'button',
            {
              type: 'button',
              className: 'aml-tier2-toggle',
              onClick: () => setShowTier2((v) => !v),
            },
            `${showTier2 ? '▾ 收起' : '▸ 展开'}二级参数 (${tier2.length})`,
          ),
          showTier2
            ? h(
                'div',
                { className: props.layout === 'horizontal' ? 'aml-param-grid' : 'aml-param-stack' },
                tier2.map((p) =>
                  h(ParamControl, {
                    key: p.key,
                    param: p,
                    value: Object.hasOwn(props.drafts, p.key) ? props.drafts[p.key] : p.value,
                    onChange: (v: string | number | boolean) => props.onDraftChange(p.key, v),
                    onAnnotate: () => props.onAnnotate('param', p.key),
                  }),
                ),
              )
            : null,
        )
      : null,
  )
}

export function FlowView({ ctx, sessionId }: FlowViewProps) {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  const [selectedWfId, setSelectedWfId] = React.useState<string>('')
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('')
  const [collapsed, setCollapsed] = React.useState(() => getStoreSnapshot().settings?.defaultFlowLayout === 'overview')
  const [draftsByNode, setDraftsByNode] = React.useState<Record<string, Record<string, string | number | boolean>>>({})
  const [savingNodeId, setSavingNodeId] = React.useState<string | null>(null)
  const [fileEditor, setFileEditor] = React.useState<ParamEditorState | null>(null)
  const [annotationDraft, setAnnotationDraft] = React.useState<{
    scope: 'workflow' | 'node' | 'param'
    nodeId?: string
    paramKey?: string
    text: string
  } | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [conflictNodeId, setConflictNodeId] = React.useState<string | null>(null)

  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot()), sessionId), [sessionId])

  const sessionWorkflows = React.useMemo(
    () => snap.workflows.filter((w) => !w.sessionId || w.sessionId === sessionId),
    [snap.workflows, sessionId],
  )
  const activeWf = React.useMemo(
    () => sessionWorkflows.find((w) => w.id === selectedWfId) ?? sessionWorkflows[0] ?? null,
    [sessionWorkflows, selectedWfId],
  )

  React.useEffect(() => {
    if (!activeWf) return
    if (!activeWf.nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(activeWf.nodes[0]?.id ?? '')
    }
  }, [activeWf, selectedNodeId])

  const annotationCounts = React.useMemo(() => {
    const counts: Record<string, number> = {}
    for (const ann of activeWf?.annotations ?? []) {
      if (ann.status !== 'resolved' && ann.nodeId) {
        counts[ann.nodeId] = (counts[ann.nodeId] ?? 0) + 1
      }
    }
    return counts
  }, [activeWf])

  const selectedNode = activeWf?.nodes.find((n) => n.id === selectedNodeId) ?? activeWf?.nodes[0] ?? null

  const handleSaveNodeParams = async (nodeId: string) => {
    if (!activeWf) return
    const updates = draftsByNode[nodeId]
    if (!updates || Object.keys(updates).length === 0) return
    setSavingNodeId(nodeId)
    setNotice(null)
    setConflictNodeId(null)
    try {
      await clientApi.updateParams(activeWf.id, nodeId, updates)
      setDraftsByNode((prev) => {
        const next = { ...prev }
        delete next[nodeId]
        return next
      })
      setNotice('参数已保存并同步至确定形式文件')
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'FILE_CONFLICT')) {
        setConflictNodeId(nodeId)
        setNotice(`磁盘上的确定形式文件已被外部修改：${err.message}`)
      } else {
        setNotice(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setSavingNodeId(null)
    }
  }

  const handleReloadFromDisk = async (nodeId: string) => {
    if (!activeWf) return
    await clientApi.syncFromDisk(activeWf.id, nodeId)
    setDraftsByNode((prev) => {
      const next = { ...prev }
      delete next[nodeId]
      return next
    })
    if (fileEditor && fileEditor.nodeId === nodeId) {
      const out = await clientApi.readConcreteFile(activeWf.id, nodeId, fileEditor.fileId)
      setFileEditor({ ...fileEditor, sha256: out.file.sha256, content: out.content })
    }
    setConflictNodeId(null)
    setNotice('已从磁盘重新加载最新确定形式文件与参数')
  }

  const handleOpenFile = async (nodeId: string, fileId: string) => {
    if (!activeWf) return
    try {
      const out = await clientApi.readConcreteFile(activeWf.id, nodeId, fileId)
      setFileEditor({
        workflowId: activeWf.id,
        nodeId,
        fileId,
        label: out.file.label,
        relativePath: out.file.relativePath,
        sha256: out.file.sha256,
        content: out.content,
      })
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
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
      setDraftsByNode((prev) => {
        const next = { ...prev }
        delete next[fileEditor.nodeId]
        return next
      })
      setFileEditor(null)
      setNotice('确定形式源文件已保存并反向同步到参数面板')
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'FILE_CONFLICT')) {
        setConflictNodeId(fileEditor.nodeId)
        setNotice(`保存冲突：${err.message}`)
      } else {
        setNotice(err instanceof Error ? err.message : String(err))
      }
    }
  }

  const handleSubmitAnnotation = async () => {
    if (!activeWf || !annotationDraft || !annotationDraft.text.trim()) return
    const targetText = annotationDraft.text.trim()
    await clientApi.addAnnotation({
      workflowId: activeWf.id,
      scope: annotationDraft.scope,
      nodeId: annotationDraft.nodeId,
      paramKey: annotationDraft.paramKey,
      text: targetText,
      status: 'sent',
    })
    const nodeLabel = activeWf.nodes.find((n) => n.id === annotationDraft.nodeId)?.label
    const prefix = annotationDraft.scope === 'workflow'
      ? `【流程修改意见 · ${activeWf.title} (${activeWf.id})】`
      : annotationDraft.scope === 'node'
        ? `【节点修改意见 · ${activeWf.title} / ${nodeLabel || annotationDraft.nodeId}】`
        : `【参数修改意见 · ${activeWf.title} / ${nodeLabel || annotationDraft.nodeId} / ${annotationDraft.paramKey}】`
    const sent = await sendPromptToSession(
      ctx,
      sessionId,
      `${prefix}\n${targetText}\n\n请先调用 aimlab_workflow(action="get", workflowId="${activeWf.id}") 查看当前配置与批注，再通过 upsert 更新流程与确定形式文件（设置 resolveAnnotations=true）。`,
    )
    setAnnotationDraft(null)
    setNotice(sent ? '批注已保存并发送给当前会话 Agent 修订' : '批注已保存；请在下方对话栏告知 Agent 处理')
  }

  const handleSubmitWorkflowJob = async () => {
    if (!activeWf) return
    setNotice(null)
    try {
      const res = await clientApi.submitJob({ sessionId, kind: 'workflow', workflowId: activeWf.id })
      setNotice(`已提交作业 ${res.job.title} (${res.job.id})，可在「作业」页签监视进度`)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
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
      notice
        ? h(
            'div',
            { className: 'aml-notice' },
            h('span', null, notice),
            h(
              'span',
              { className: 'aml-overview-actions' },
              conflictNodeId
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'aml-btn aml-btn-primary',
                      onClick: () => void handleReloadFromDisk(conflictNodeId),
                    },
                    '重新加载磁盘最新内容',
                  )
                : null,
              h('button', { type: 'button', className: 'aml-btn-link', onClick: () => { setNotice(null); setConflictNodeId(null) } }, '×'),
            ),
          )
        : null,
      collapsed
        ? h(
            React.Fragment,
            null,
            h(DagCanvas, {
              mode: 'mini',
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
                      onClick: () => setAnnotationDraft({ scope: 'workflow', text: '' }),
                    },
                    '整体流程批注',
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void handleSubmitWorkflowJob() },
                    '提交运行',
                  ),
                ),
              ),
              activeWf.nodes.map((node) =>
                h(NodeParamPanel, {
                  key: node.id,
                  layout: 'horizontal',
                  workflow: activeWf,
                  node,
                  drafts: draftsByNode[node.id] ?? {},
                  onDraftChange: (k: string, v: string | number | boolean) =>
                    setDraftsByNode((prev) => ({ ...prev, [node.id]: { ...(prev[node.id] ?? {}), [k]: v } })),
                  onSaveParams: () => void handleSaveNodeParams(node.id),
                  onOpenFile: (fid: string) => void handleOpenFile(node.id, fid),
                  onAnnotate: (scope: 'node' | 'param', paramKey?: string) => setAnnotationDraft({ scope, nodeId: node.id, paramKey, text: '' }),
                  saving: savingNodeId === node.id,
                }),
              ),
            ),
          )
        : h(
            'div',
            { className: 'aml-flow-split' },
            h(
              'div',
              { className: 'aml-flow-canvas-pane' },
              h(DagCanvas, {
                mode: 'flow',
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
                      onClick: () => setAnnotationDraft({ scope: 'workflow', text: '' }),
                    },
                    '对整体流程提意见',
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void handleSubmitWorkflowJob() },
                    '提交运行',
                  ),
                ),
              }),
            ),
            h(
              'aside',
              { className: 'aml-flow-param-pane' },
              selectedNode
                ? h(NodeParamPanel, {
                    key: selectedNode.id,
                    layout: 'vertical',
                    workflow: activeWf,
                    node: selectedNode,
                    drafts: draftsByNode[selectedNode.id] ?? {},
                    onDraftChange: (k: string, v: string | number | boolean) =>
                      setDraftsByNode((prev) => ({
                        ...prev,
                        [selectedNode.id]: { ...(prev[selectedNode.id] ?? {}), [k]: v },
                      })),
                    onSaveParams: () => void handleSaveNodeParams(selectedNode.id),
                    onOpenFile: (fid: string) => void handleOpenFile(selectedNode.id, fid),
                    onAnnotate: (scope: 'node' | 'param', paramKey?: string) =>
                      setAnnotationDraft({ scope, nodeId: selectedNode.id, paramKey, text: '' }),
                    saving: savingNodeId === selectedNode.id,
                  })
                : null,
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
            h('textarea', {
              className: 'aml-code-editor',
              value: fileEditor.content,
              spellcheck: false,
              onChange: (e: { target: HTMLTextAreaElement }) =>
                setFileEditor({ ...fileEditor, content: e.target.value }),
            }),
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
              h('span', null),
              h(
                'div',
                { className: 'aml-modal-btns' },
                h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => setAnnotationDraft(null) }, '取消'),
                h('button', { type: 'button', className: 'aml-btn aml-btn-primary', onClick: () => void handleSubmitAnnotation() }, '发送给 Agent 修正'),
              ),
            ),
          ),
        )
      : null,
  )
}
