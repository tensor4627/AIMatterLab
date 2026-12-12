import { describeDag, layoutDag, relatedBranches } from './dag-layout.ts'
import { isException } from '../shared/job-sort.ts'
import type { JobNodeState, JobStatus, WorkflowEdge, WorkflowNode } from '../shared/types.ts'
import { h, React } from './runtime.ts'

type GraphNode = Pick<WorkflowNode, 'id' | 'label' | 'toolId' | 'toolName' | 'resourceId' | 'params' | 'concreteFiles' | 'status' | 'inputs' | 'outputs'>

export interface DagCanvasProps {
  readonly mode: 'flow' | 'mini' | 'job'
  readonly nodes: readonly GraphNode[]
  readonly edges: readonly WorkflowEdge[]
  readonly selectedNodeId?: string
  readonly onSelectNode: (nodeId: string) => void
  readonly jobNodes?: readonly JobNodeState[]
  readonly annotationCounts?: Readonly<Record<string, number>>
  readonly onToggleCollapse?: () => void
  readonly headerActions?: unknown
}

const roleLabels = { tool: '工具', user_input: '用户输入', intermediate: '中间产物', target: '目标输出' }
const shortName = (name: string, limit: number) => {
  const chars = Array.from(name)
  if (chars.length <= limit) return name
  const tail = Math.max(1, Math.min(6, limit - 4))
  return chars.slice(0, limit - tail - 1).join('') + '…' + chars.slice(-tail).join('')
}

export const jobNodeStatusLabel: Record<JobNodeState['status'], string> = {
  pending: '等待中', submitting: '提交中', queued: '排队中', running: '运行中',
  completed: '已完成', failed: '失败', cancelled: '已取消', unknown: '状态未知',
}

function jobStatusTone(status?: JobStatus): string {
  if (status === 'completed') return 'done'
  if (status && isException(status)) return 'error'
  if (status === 'running' || status === 'queued' || status === 'submitting') return 'active'
  if (status === 'cancelled') return 'muted'
  return 'pending'
}

// Reuse the fill element as a node completes so the surface rises without a timer.
function nodeFill(status?: JobNodeState['status']) {
  if (status !== 'running' && status !== 'completed') return null
  return h('span', { className: 'aml-node-fill', 'aria-hidden': true },
    status === 'running' ? h('svg', { className: 'aml-node-wave', viewBox: '0 0 400 14', preserveAspectRatio: 'none', focusable: 'false' },
      h('path', { opacity: 0.52, d: 'M0 5 Q50 13 100 5 T200 5 T300 5 T400 5 V14 H0Z' }),
      h('path', { d: 'M0 7 Q50 -3 100 7 T200 7 T300 7 T400 7 V14 H0Z' }),
    ) : null)
}

export function DagCanvas(props: DagCanvasProps) {
  const [manualZoom, setZoom] = React.useState<number | 'fit' | null>(null)
  const [size, setSize] = React.useState({ width: 0, height: 0 })
  const [query, setQuery] = React.useState('')
  const [onlyIssues, setOnlyIssues] = React.useState(false)
  const [hover, setHover] = React.useState<number | null>(null)
  const graph = React.useMemo(() => describeDag(props.nodes, props.edges), [props.nodes, props.edges])
  const jobById = React.useMemo(() => new Map(props.jobNodes?.map((n) => [n.nodeId, n])), [props.jobNodes])
  const issues = React.useMemo(() => props.nodes.filter((n) => {
    const job = jobById.get(n.id)
    return job ? isException(job.status) : n.status === 'missing_input' || n.status === 'needs_env'
  }).map((n) => n.id), [props.nodes, jobById])
  const filtered = onlyIssues && issues.length > 0
  const visible = React.useMemo(() => filtered ? relatedBranches(graph.links, issues) : undefined, [graph, issues, filtered])
  React.useEffect(() => {
    if (!issues.length || (visible && props.selectedNodeId && !visible.has(props.selectedNodeId))) setOnlyIssues(false)
  }, [issues, visible, props.selectedNodeId])
  const layout = React.useMemo(() => layoutDag(graph, size.width, size.height, visible), [graph, size, visible])
  const { nodeWidth: nodeW, nodeHeight: nodeH } = layout
  const fitZoom = Math.max(0.1, Math.floor(layout.fit * 100) / 100)
  const zoom = manualZoom === 'fit' ? fitZoom : manualZoom ?? (size.width ? Math.max(props.mode === 'job' ? 0.8 : 0.84, fitZoom) : 1)
  const keyword = query.trim().toLowerCase()
  // Moving between matches is explicit. Typing in Jobs must not issue remote log reads.
  const matches = React.useMemo(() => keyword ? props.nodes.filter((n) =>
    (!visible || visible.has(n.id)) &&
    [n.id, n.label, n.toolId, n.toolName, n.resourceId, jobById.get(n.id)?.schedulerJobId,
      ...graph.badges.get(n.id)!.flatMap((badge) => badge.names),
    ].some((s) => s?.toLowerCase().includes(keyword)),
  ).map((n) => n.id) : issues, [keyword, visible, props.nodes, issues, graph, jobById])
  const index = matches.indexOf(props.selectedNodeId ?? '')
  const step = (delta: number) => {
    if (matches.length) props.onSelectNode(matches[((index < 0 && delta < 0 ? 0 : index) + delta + matches.length) % matches.length])
  }
  const viewport = React.useRef<HTMLDivElement | null>(null)
  React.useEffect(() => {
    const pane = viewport.current
    if (!pane) return
    const resize = new ResizeObserver(() => setSize({ width: pane.clientWidth, height: pane.clientHeight }))
    resize.observe(pane, { box: 'border-box' })
    return () => resize.disconnect()
  }, [props.mode])
  const selected = layout.coords.get(props.selectedNodeId ?? '')
  React.useEffect(() => {
    const pane = viewport.current
    if (!pane || !selected) return
    const reveal = (start: number, span: number, scroll: number, available: number) => {
      if (start * zoom >= scroll && (start + span) * zoom <= scroll + available) return scroll
      return Math.max(0, (start + span / 2) * zoom - available / 2)
    }
    pane.scrollLeft = reveal(selected.x, nodeW, pane.scrollLeft, pane.clientWidth)
    pane.scrollTop = reveal(selected.y, nodeH, pane.scrollTop, pane.clientHeight)
  }, [selected?.x, selected?.y, zoom, props.mode, size, nodeH, nodeW])

  const selectedMini = React.useRef<HTMLButtonElement | null>(null)
  React.useEffect(() => {
    selectedMini.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [props.mode, props.selectedNodeId])

  if (props.mode === 'mini') {
    return h(
      'div',
      { className: 'aml-dag-mini' },
      h(
        'div',
        { className: 'aml-dag-mini-track' },
        props.nodes.map((node, idx) => {
          const active = node.id === props.selectedNodeId
          const status = jobById.get(node.id)?.status
          const annCount = props.annotationCounts?.[node.id] ?? 0
          return h(
            React.Fragment,
            { key: node.id },
            idx > 0 ? h('span', { className: 'aml-dag-mini-arrow', 'aria-hidden': true },
              props.edges.some((e) => e.fromNodeId === props.nodes[idx - 1].id && e.toNodeId === node.id) ? '→' : '·') : null,
            h(
              'button',
              {
                type: 'button',
                className: `aml-dag-mini-node${active ? ' is-selected' : ''}`,
                ref: active ? selectedMini : undefined,
                'aria-pressed': active,
                'data-run-status': status,
                onClick: () => props.onSelectNode(node.id),
              },
              nodeFill(status),
              h('span', { className: `aml-dot aml-dot-${status ? jobStatusTone(status) : node.status}` }),
              h('span', { className: 'aml-dag-mini-label' }, node.label),
              status ? h('span', { className: 'aml-dag-mini-status' }, jobNodeStatusLabel[status]) : null,
              annCount > 0 ? h('span', { className: 'aml-badge' }, String(annCount)) : null,
            ),
          )
        }),
      ),
      props.onToggleCollapse
        ? h(
            'button',
            { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: props.onToggleCollapse },
            '展开流程图',
          )
        : null,
    )
  }

  const wireClass = (i: number) => {
    const wire = layout.wires[i]
    const active = hover === i || wire.from === props.selectedNodeId || wire.to === props.selectedNodeId
    return 'aml-dag-edge' + (active ? ' is-active' : '')
  }
  return h(
    'div',
    { className: `aml-dag-wrap aml-dag-${props.mode}${layout.vertical ? ' is-vertical' : ''}` },
    h(
      'div',
      { className: 'aml-dag-toolbar' },
      h(
        'div',
        { className: 'aml-dag-toolbar-left' },
        h('span', { className: 'aml-muted' }, filtered ? `节点 ${layout.coords.size}/${props.nodes.length}` : `节点 ${props.nodes.length} · 连线 ${props.edges.length}`),
        h(
          'button',
          { type: 'button', className: 'aml-btn-icon', title: '缩小', onClick: () => setZoom(Math.max(0.1, Number((zoom - 0.1).toFixed(2)))) },
          '−',
        ),
        h('span', { className: 'aml-zoom-val' }, `${Math.round(zoom * 100)}%`),
        h(
          'button',
          { type: 'button', className: 'aml-btn-icon', title: '放大', onClick: () => setZoom(Math.min(1.4, Number((zoom + 0.1).toFixed(2)))) },
          '+',
        ),
        h(
          'button',
          { type: 'button', className: 'aml-btn-icon', title: '重置缩放', onClick: () => setZoom(1) },
          '1:1',
        ),
        h('button', { type: 'button', className: 'aml-btn-icon', title: '适应画布', onClick: () => setZoom('fit') }, '适应'),
      ),
      h(
        'div',
        { className: 'aml-dag-toolbar-right' },
        props.headerActions,
        props.onToggleCollapse
          ? h(
              'button',
              { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: props.onToggleCollapse },
              '收起为小图',
            )
          : null,
      ),
    ),
    h('div', { className: 'aml-dag-options' },
      h('div', { className: 'aml-dag-legend', 'aria-label': '流程图图例' },
        Object.entries(roleLabels).map(([kind, label]) =>
          h('span', { key: kind, 'data-kind': kind }, label))),
      h('div', { className: 'aml-dag-find' },
        h('input', {
          type: 'search', placeholder: '搜索节点', 'aria-label': '搜索节点', title: '按名称、工具、资源或编号搜索，按回车定位',
          value: query, className: 'aml-input aml-input-sm',
          onChange: (e: { target: HTMLInputElement }) => setQuery(e.target.value),
          onKeyDown: (e: KeyboardEvent) => {
            if (e.isComposing) return
            if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
            if (e.key === 'Escape') setQuery('')
          },
        }),
        keyword || filtered ? h(React.Fragment, null,
          h('span', { className: 'aml-muted', role: 'status' }, matches.length ? (index < 0 ? matches.length + ' 项' : (index + 1) + '/' + matches.length) : '无匹配'),
          h('button', { type: 'button', className: 'aml-btn-icon', disabled: !matches.length, 'aria-label': '上一个匹配节点', onClick: () => step(-1) }, '↑'),
          h('button', { type: 'button', className: 'aml-btn-icon', disabled: !matches.length, 'aria-label': '下一个匹配节点', onClick: () => step(1) }, '↓'),
        ) : null,
        issues.length ? h('button', {
          type: 'button', className: 'aml-btn aml-btn-ghost', 'aria-pressed': filtered,
          title: '仅显示异常节点及其上游和下游，点击再次显示全部',
          onClick: () => {
            setQuery('')
            setOnlyIssues(!filtered)
            if (!filtered && !issues.includes(props.selectedNodeId ?? '')) props.onSelectNode(issues[0])
          },
        }, filtered ? '显示全部' : '异常分支 ' + issues.length) : null,
      ),
    ),
    h(
      'div',
      { className: 'aml-dag-scroll', ref: viewport },
      h(
        'div',
        {
          className: 'aml-dag-stage',
          style: {
            width: `${layout.width * zoom}px`,
            height: `${layout.height * zoom}px`,
          },
        },
        h(
          'div',
          {
            className: 'aml-dag-scaled',
            style: {
              width: `${layout.width}px`,
              height: `${layout.height}px`,
              transform: `scale(${zoom})`,
              transformOrigin: 'top left',
            },
          },
          h('svg', { className: 'aml-dag-svg', width: layout.width, height: layout.height },
            layout.wires.map((wire, i) => {
              const { start, end, path, names } = wire
              return h('g', {
                key: i, 'data-kind': wire.kind, className: wireClass(i),
                onMouseEnter: () => setHover(i), onMouseLeave: () => setHover(null),
              },
                h('title', null, names.join('\n') || '依赖关系'),
                h('path', { className: 'aml-wire-hit', d: path, fill: 'none' }),
                h('path', { className: 'aml-wire-line', d: path, fill: 'none' }),
                h('circle', { cx: start.x, cy: start.y, r: 3.5, stroke: 'currentColor', strokeWidth: 1.6, fill: 'var(--aml-card)' }),
                h('path', { transform: `translate(${end.x} ${end.y}) rotate(${layout.vertical ? 90 : 0})`, d: 'M-9 -4 L0 0 L-9 4 Z', fill: 'currentColor' }),
              )
            }),
          ),
          layout.wires.map(({ names, label, labelWidth, kind, count }, i) => {
            if (!names.length || (labelWidth < 40 && hover !== i)) return null
            const limit = Math.max(3, Math.floor((labelWidth - (count > 1 ? 30 : 14)) / (/[\u3000-\u9fff\uff00-\uffef]/.test(names[0]) ? 10 : 7.5)))
            return h('span', {
              key: i, className: 'aml-dag-edge-label ' + wireClass(i), 'data-kind': kind,
              title: names.join('\n'), style: { left: label.x, top: label.y, maxWidth: Math.max(labelWidth, 42) },
              onMouseEnter: () => setHover(i), onMouseLeave: () => setHover(null),
            }, h('span', null, shortName(names[0], limit)),
            count > 1 ? h('b', null, '+' + (count - 1)) : null)
          }),
          props.nodes.map((node) => {
            const pos = layout.coords.get(node.id)
            if (!pos) return null
            const selected = node.id === props.selectedNodeId
            const jobNode = jobById.get(node.id)
            const badges = graph.badges.get(node.id)!
            const foot = jobNode?.schedulerJobId ? `Job #${jobNode.schedulerJobId}`
              : `一级参数 ${node.params.filter((p) => p.tier === 1).length} · 文件 ${node.concreteFiles.length}`
            const tone = jobNode ? jobStatusTone(jobNode.status) : node.status
            const annCount = props.annotationCounts?.[node.id] ?? 0
            return h(
              'button',
              {
                key: node.id,
                type: 'button',
                'aria-pressed': selected,
                'data-run-status': jobNode?.status,
                title: [node.label, node.toolName || node.toolId, node.resourceId, jobNode && jobNodeStatusLabel[jobNode.status], foot,
                  ...badges.map(({ kind, names }) => roleLabels[kind] + ' · ' + names.join('、'))].filter(Boolean).join('\n'),
                'data-match': keyword && matches.includes(node.id) ? '' : undefined,
                className: `aml-dag-node aml-tone-${tone}${selected ? ' is-selected' : ''}`,
                style: { left: `${pos.x}px`, top: `${pos.y}px`, width: `${nodeW}px`, height: `${nodeH}px` },
                onClick: () => props.onSelectNode(node.id),
              },
              nodeFill(jobNode?.status),
              h(
                'div',
                { className: 'aml-dag-node-top' },
                h('span', { className: `aml-dot aml-dot-${tone}` }),
                h('strong', { className: 'aml-dag-node-title' }, node.label),
                annCount > 0 ? h('span', { className: 'aml-badge' }, `${annCount}`) : null,
              ),
              h(
                'div',
                { className: 'aml-dag-node-meta' },
                h('span', { className: 'aml-dag-tool', 'data-kind': 'tool', title: node.toolName || node.toolId }, node.toolName || node.toolId),
                h('span', null, jobNode ? jobNodeStatusLabel[jobNode.status] : node.resourceId),
              ),
              badges.length ? badges.map(({ kind, names }) => h('span', {
                key: kind, className: 'aml-dag-badge', 'data-kind': kind, title: names.join('\n'),
              }, h('b', null, roleLabels[kind]), h('span', null, shortName(names[0], /[\u3000-\u9fff\uff00-\uffef]/.test(names[0]) ? 7 : 13)),
              names.length > 1 ? h('b', null, '+' + (names.length - 1)) : null))
                : h('div', { className: 'aml-dag-node-foot' }, foot),
            )
          }),
        ),
      ),
    ),
  )
}
