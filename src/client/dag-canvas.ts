import type { JobNodeState, JobStatus, WorkflowEdge, WorkflowNode } from '../shared/types.ts'
import { h, React } from './runtime.ts'

export interface DagCanvasProps {
  readonly mode: 'flow' | 'mini' | 'job'
  readonly nodes: readonly WorkflowNode[]
  readonly edges: readonly WorkflowEdge[]
  readonly selectedNodeId?: string
  readonly onSelectNode: (nodeId: string) => void
  readonly jobNodes?: readonly JobNodeState[]
  readonly annotationCounts?: Readonly<Record<string, number>>
  readonly onToggleCollapse?: () => void
  readonly headerActions?: unknown
}

function computeLayers(nodes: readonly WorkflowNode[], edges: readonly WorkflowEdge[]): {
  readonly coords: ReadonlyMap<string, { readonly col: number; readonly row: number; readonly x: number; readonly y: number }>
  readonly width: number
  readonly height: number
} {
  const parents = new Map<string, string[]>()
  for (const n of nodes) parents.set(n.id, [])
  for (const e of edges) {
    parents.get(e.toNodeId)?.push(e.fromNodeId)
  }

  const colMap = new Map<string, number>()
  const visiting = new Set<string>()
  const getCol = (id: string): number => {
    if (colMap.has(id)) return colMap.get(id)!
    if (visiting.has(id)) return 0
    visiting.add(id)
    const ps = parents.get(id) ?? []
    const col = ps.length === 0 ? 0 : Math.max(...ps.map(getCol)) + 1
    visiting.delete(id)
    colMap.set(id, col)
    return col
  }

  const byCol = new Map<number, WorkflowNode[]>()
  for (const n of nodes) {
    const c = getCol(n.id)
    const list = byCol.get(c) ?? []
    list.push(n)
    byCol.set(c, list)
  }

  const coords = new Map<string, { readonly col: number; readonly row: number; readonly x: number; readonly y: number }>()
  let maxCol = 0
  let maxRow = 0
  for (const [col, list] of byCol) {
    maxCol = Math.max(maxCol, col)
    list.forEach((n, row) => {
      maxRow = Math.max(maxRow, row)
      const x = 36 + col * 270
      const y = 32 + row * 124
      coords.set(n.id, { col, row, x, y })
    })
  }

  return {
    coords,
    width: Math.max(540, (maxCol + 1) * 270 + 48),
    height: Math.max(240, (maxRow + 1) * 124 + 56),
  }
}

function jobStatusTone(status?: JobStatus): string {
  if (status === 'completed') return 'done'
  if (status === 'failed' || status === 'unknown') return 'error'
  if (status === 'running' || status === 'queued' || status === 'submitting') return 'active'
  if (status === 'cancelled') return 'muted'
  return 'pending'
}

export function DagCanvas(props: DagCanvasProps) {
  const [zoom, setZoom] = React.useState(1)
  const [hoverEdgeId, setHoverEdgeId] = React.useState<string | null>(null)

  const layout = React.useMemo(() => computeLayers(props.nodes, props.edges), [props.nodes, props.edges])
  const jobById = React.useMemo(() => {
    const m = new Map<string, JobNodeState>()
    for (const jn of props.jobNodes ?? []) m.set(jn.nodeId, jn)
    return m
  }, [props.jobNodes])

  if (props.mode === 'mini') {
    return h(
      'div',
      { className: 'aml-dag-mini' },
      h(
        'div',
        { className: 'aml-dag-mini-track' },
        props.nodes.map((node, idx) => {
          const active = node.id === props.selectedNodeId
          const annCount = props.annotationCounts?.[node.id] ?? 0
          return h(
            React.Fragment,
            { key: node.id },
            idx > 0 ? h('span', { className: 'aml-dag-mini-arrow', 'aria-hidden': true }, '→') : null,
            h(
              'button',
              {
                type: 'button',
                className: `aml-dag-mini-node${active ? ' is-selected' : ''}`,
                onClick: () => props.onSelectNode(node.id),
              },
              h('span', { className: `aml-dot aml-dot-${node.status}` }),
              h('span', { className: 'aml-dag-mini-label' }, node.label),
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

  const nodeW = 216
  const nodeH = 86

  return h(
    'div',
    { className: `aml-dag-wrap aml-dag-${props.mode}` },
    h(
      'div',
      { className: 'aml-dag-toolbar' },
      h(
        'div',
        { className: 'aml-dag-toolbar-left' },
        h('span', { className: 'aml-muted' }, `节点 ${props.nodes.length} · 连线 ${props.edges.length}`),
        h(
          'button',
          { type: 'button', className: 'aml-btn-icon', title: '缩小', onClick: () => setZoom((z) => Math.max(0.65, Number((z - 0.1).toFixed(2)))) },
          '−',
        ),
        h('span', { className: 'aml-zoom-val' }, `${Math.round(zoom * 100)}%`),
        h(
          'button',
          { type: 'button', className: 'aml-btn-icon', title: '放大', onClick: () => setZoom((z) => Math.min(1.4, Number((z + 0.1).toFixed(2)))) },
          '+',
        ),
        h(
          'button',
          { type: 'button', className: 'aml-btn-icon', title: '重置缩放', onClick: () => setZoom(1) },
          '1:1',
        ),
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
    h(
      'div',
      { className: 'aml-dag-scroll' },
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
          h(
            'svg',
            {
              className: 'aml-dag-svg',
              width: layout.width,
              height: layout.height,
              viewBox: `0 0 ${layout.width} ${layout.height}`,
            },
            h(
              'defs',
              null,
              h(
                'marker',
                { id: 'aml-arrow', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto' },
                h('path', { d: 'M0,1 L7,4 L0,7 z', fill: 'currentColor' }),
              ),
            ),
            props.edges.map((edge) => {
              const from = layout.coords.get(edge.fromNodeId)
              const to = layout.coords.get(edge.toNodeId)
              if (!from || !to) return null
              const x1 = from.x + nodeW
              const y1 = from.y + nodeH / 2
              const x2 = to.x
              const y2 = to.y + nodeH / 2
              const cx = Math.max(40, Math.abs(x2 - x1) * 0.45)
              const d = `M ${x1} ${y1} C ${x1 + cx} ${y1}, ${x2 - cx} ${y2}, ${x2} ${y2}`
              const highlighted = hoverEdgeId === edge.id ||
                edge.fromNodeId === props.selectedNodeId ||
                edge.toNodeId === props.selectedNodeId
              return h(
                'g',
                {
                  key: edge.id,
                  className: `aml-dag-edge${highlighted ? ' is-active' : ''}`,
                  onMouseEnter: () => setHoverEdgeId(edge.id),
                  onMouseLeave: () => setHoverEdgeId((cur) => (cur === edge.id ? null : cur)),
                },
                h('path', { d, fill: 'none', markerEnd: 'url(#aml-arrow)' }),
                edge.artifactName || edge.fromPort
                  ? h(
                      'text',
                      { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 6, textAnchor: 'middle', className: 'aml-dag-edge-label' },
                      edge.artifactName || `${edge.fromPort}→${edge.toPort}`,
                    )
                  : null,
              )
            }),
          ),
          props.nodes.map((node) => {
            const pos = layout.coords.get(node.id)
            if (!pos) return null
            const selected = node.id === props.selectedNodeId
            const jobNode = jobById.get(node.id)
            const tone = props.mode === 'job' ? jobStatusTone(jobNode?.status) : node.status
            const annCount = props.annotationCounts?.[node.id] ?? 0
            return h(
              'button',
              {
                key: node.id,
                type: 'button',
                className: `aml-dag-node aml-tone-${tone}${selected ? ' is-selected' : ''}`,
                style: { left: `${pos.x}px`, top: `${pos.y}px`, width: `${nodeW}px`, height: `${nodeH}px` },
                onClick: () => props.onSelectNode(node.id),
              },
              h('span', { className: 'aml-port aml-port-in', 'aria-hidden': true }),
              h('span', { className: 'aml-port aml-port-out', 'aria-hidden': true }),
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
                h('span', null, node.toolName || node.toolId),
                h('span', null, props.mode === 'job' ? (jobNode?.status ?? 'pending') : node.resourceId),
              ),
              h(
                'div',
                { className: 'aml-dag-node-foot' },
                props.mode === 'job' && jobNode?.schedulerJobId
                  ? `Job #${jobNode.schedulerJobId}`
                  : `一级参数 ${node.params.filter((p) => p.tier === 1).length} · 文件 ${node.concreteFiles.length}`,
              ),
            )
          }),
        ),
      ),
    ),
  )
}
