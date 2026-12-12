import type { PortSpec, WorkflowEdge, WorkflowNode } from '../shared/types.ts'

export type DiagramNode = Pick<WorkflowNode, 'id' | 'inputs' | 'outputs'>
export type BadgeKind = 'user_input' | 'intermediate' | 'target'
type Badge = { kind: BadgeKind; names: string[] }
type Link = {
  from: string
  to: string
  names: string[]
  count: number
  kind?: 'intermediate' | 'target'
}

function ports(items: readonly PortSpec[] = []): PortSpec[] {
  // Older tool templates can contain bare names.
  if (!Array.isArray(items)) return []
  return items.map((p) => typeof p === 'string' ? { name: p } : p).filter((p) => typeof p?.name === 'string' && p.name.trim())
}

// Preserve the full graph's roles while filtering the view. An input supplied by a
// hidden parent is still bound. A hidden child does not turn its parent into a target.
export function describeDag(nodes: readonly DiagramNode[], edges: readonly WorkflowEdge[]) {
  const indexed = new Map(nodes.map((node) => [node.id, {
    incoming: new Set<string>(), outgoing: new Set<string>(), outputs: ports(node.outputs),
  }]))
  const groups = new Map<string, Link>()
  for (const e of edges) {
    const from = indexed.get(e.fromNodeId)
    const to = indexed.get(e.toNodeId)
    if (!from || !to || from === to) continue
    const file = e.artifactName?.trim()
    from.outgoing.add(e.fromPort)
    to.incoming.add(e.toPort)
    if (file) { from.outgoing.add(file); to.incoming.add(file) }
    const key = JSON.stringify([e.fromNodeId, e.toNodeId])
    const link: Link = groups.get(key) ?? { from: e.fromNodeId, to: e.toNodeId, names: [], count: 0 }
    groups.set(key, link)
    link.count++
    const name = file || e.fromPort || e.toPort
    if (!name) continue
    const role = from.outputs.find((port) => port.name === e.fromPort)?.role
      ?? from.outputs.find((port) => port.name === file)?.role
    if (role === 'target') link.kind = 'target'
    else if (role !== 'auxiliary') link.kind ??= 'intermediate'
    if (!link.names.includes(name)) link.names.push(name)
  }
  const badges = new Map<string, Badge[]>()
  for (const node of nodes) {
    const { incoming, outgoing, outputs } = indexed.get(node.id)!
    const rows: Badge[] = []
    const add = (kind: BadgeKind, items: PortSpec[]) => {
      const names = [...new Set(items.map((p) => p.name))]
      if (names.length) rows.push({ kind, names })
    }
    add('user_input', ports(node.inputs).filter((p) => p.role === 'user_input'
      || (!p.role && p.required !== false && !incoming.has(p.name))))
    add('intermediate', outputs.filter((p) => p.role === 'intermediate' && !outgoing.has(p.name)))
    const terminal = !outgoing.size && !outputs.some((p) => p.role === 'target')
    add('target', outputs.filter((p) => p.role === 'target' || (terminal && !p.role)))
    badges.set(node.id, rows)
  }
  return { badges, links: Array.from(groups.values()) }
}

type Diagram = ReturnType<typeof describeDag>

export function relatedBranches(links: Diagram['links'], focus: string[]) {
  const result = new Set(focus)
  // Walk each direction separately so a shared root never pulls in sibling branches.
  for (const forward of [true, false]) {
    const next = new Map<string, string[]>()
    for (const { from, to } of links) {
      const [a, b] = forward ? [from, to] : [to, from]
      if (!next.has(a)) next.set(a, [])
      next.get(a)!.push(b)
    }
    const seen = new Set(focus)
    for (const id of seen) {
      for (const other of next.get(id) ?? []) { seen.add(other); result.add(other) }
    }
  }
  return result
}

type Point = { x: number; y: number }
const pad = 20
const nodeWidth = 196

export function layoutDag(diagram: Diagram, width: number, height: number, visible?: Set<string>) {
  const ids = [...diagram.badges.keys()].filter((id) => !visible || visible.has(id))
  const links = visible ? diagram.links.filter((e) => visible.has(e.from) && visible.has(e.to)) : diagram.links
  const nodeHeight = 100 + 26 * (Math.max(1, ...ids.map((id) => diagram.badges.get(id)!.length)) - 1)
  // Disconnected parameter sweeps do not need routing gaps.
  if (!links.length) {
    const cols = Math.min(ids.length || 1, Math.max(1, Math.floor((width - pad) / (nodeWidth + pad))))
    const w = cols * (nodeWidth + pad) + pad
    const h = Math.ceil(ids.length / cols) * (nodeHeight + pad) + pad
    const coords = new Map(ids.map((id, i) => [id, {
      x: pad + i % cols * (nodeWidth + pad), y: pad + Math.floor(i / cols) * (nodeHeight + pad),
    }]))
    return { coords, nodeWidth, nodeHeight, width: w, height: h, vertical: false, fit: Math.min(1, width / w, height / h), wires: [] }
  }
  const info = new Map(ids.map((id) => [id, { parents: [] as string[], children: [] as string[], rank: 0, slot: 0, pending: 0 }]))
  for (const { from, to } of links) {
    info.get(from)!.children.push(to)
    info.get(to)!.parents.push(from)
    info.get(to)!.pending++
  }
  const roots = ids.filter((id) => !info.get(id)!.pending)
  for (const id of roots) {
    const parent = info.get(id)!
    for (const child of parent.children) {
      const next = info.get(child)!
      next.rank = Math.max(next.rank, parent.rank + 1)
      if (!--next.pending) roots.push(child)
    }
  }

  const layers: string[][] = []
  for (const id of ids) {
    const item = info.get(id)!
    const layer = layers[item.rank] ??= []
    item.slot = layer.push(id) - 1
  }
  // Stable barycentric sweeps reorder only the diagram, never the submitted nodes.
  for (const side of ['parents', 'children', 'parents'] as const) {
    for (const layer of side === 'parents' ? layers : [...layers].reverse()) {
      const center = (id: string) => {
        const n = info.get(id)!
        return n[side].length ? n[side].reduce((sum, other) => sum + info.get(other)!.slot, 0) / n[side].length : n.slot
      }
      layer.sort((a, b) => center(a) - center(b))
      layer.forEach((id, i) => { info.get(id)!.slot = i })
    }
  }
  const columns = layers.length
  const rows = Math.max(1, ...layers.map((layer) => layer.length))
  const distance = (e: Link) => info.get(e.to)!.rank - info.get(e.from)!.rank
  const skips = links.filter((e) => distance(e) > 1).sort((a, b) => distance(a) - distance(b))
  const tracks = new Map(skips.map((link, index) => [link, index]))
  const dimensions = (vertical: boolean) => {
    const depth = vertical ? nodeHeight : nodeWidth
    const breadth = vertical ? nodeWidth : nodeHeight
    const lane = vertical ? 114 : 30
    const gap = (vertical ? 58 : 122) + 8 * skips.length
    const pitch = breadth + 24
    const span = rows * pitch - 24
    const inset = pad + skips.length * lane
    const length = pad * 2 + Math.max(0, columns - 1) * (depth + gap) + depth
    const full = inset + span + pad
    const w = vertical ? full : length
    const h = vertical ? length : full
    return { vertical, depth, breadth, lane, gap, pitch, span, inset, width: w, height: h, fit: Math.min(1, width / w, height / h) }
  }
  const across = dimensions(false)
  const down = dimensions(true)
  const dims = down.fit > across.fit + 0.04 ? down : across
  const { vertical, depth, breadth, lane, gap, pitch, span, inset } = dims
  const point = (u: number, v: number): Point => vertical ? { x: v, y: u } : { x: u, y: v }
  const pos = (u: number, v: number) => vertical ? v + ',' + u : u + ',' + v
  const coords = new Map<string, Point>()
  const u = (id: string) => pad + info.get(id)!.rank * (depth + gap)
  const v = (id: string) => {
    const { rank, slot } = info.get(id)!
    return inset + (rows - layers[rank].length) * pitch / 2 + slot * pitch + breadth / 2
  }
  for (const [id, n] of info) {
    coords.set(id, point(u(id), v(id) - breadth / 2))
    const order = (other: string) => {
      const steps = Math.abs(info.get(other)!.rank - n.rank)
      return steps > 1 ? -steps : v(other)
    }
    for (const list of [n.parents, n.children]) list.sort((a, b) => order(a) - order(b))
  }
  const port = (id: string, others: string[], peer: string) =>
    v(id) + (others.indexOf(peer) - (others.length - 1) / 2) * Math.min(32, (breadth - 26) / Math.max(1, others.length - 1))

  // Reserve one clear spot per caption at the centre of a routing gap. A dense
  // crossing can share a midpoint, so spread the routes before drawing the curves.
  const routes = links.map((link) => {
    const { from, to } = link
    const a = port(from, info.get(from)!.children, to)
    const b = port(to, info.get(to)!.parents, from)
    return { link, a, b, mid: (a + b) / 2, labelWidth: vertical ? 146 : 98, trunk: 0 }
  })
  const gaps = new Map<number, typeof routes>()
  for (const route of routes) {
    if (tracks.has(route.link)) continue
    const rank = info.get(route.link.from)!.rank
    if (!gaps.has(rank)) gaps.set(rank, [])
    gaps.get(rank)!.push(route)
  }
  for (const band of gaps.values()) {
    // A large split/join uses a shared trunk. Each branch then sits on the
    // same row (or column) as its own card, even far from the common endpoint.
    if (band.length >= 4) {
      const split = band.every((r) => r.link.from === band[0].link.from)
      const join = band.every((r) => r.link.to === band[0].link.to)
      if (split || join) {
        const ordered = band.map((r) => split ? r.a : r.b).sort((a, b) => a - b)
        const anchor = (ordered[0] + ordered[ordered.length - 1]) / 2
        for (const r of band) {
          r.trunk = split ? 1 : -1
          if (split) r.a = anchor
          else r.b = anchor
          r.mid = split ? r.b : r.a
          if (!vertical) r.labelWidth = 82
        }
        continue
      }
    }
    band.sort((a, b) => a.mid - b.mid)
    const space = Math.min(vertical ? 152 : 30, span / band.length)
    const first = inset + space / 2
    const last = inset + span - space / 2
    // Balance pressure from both sides so the middle branch stays straight.
    let previous = first - space
    const forward = band.map(({ mid }, i) => {
      previous = Math.min(last - (band.length - i - 1) * space, Math.max(mid, previous + space))
      return previous
    })
    let next = last + space
    for (let i = band.length - 1; i >= 0; i--) {
      const route = band[i]
      next = Math.max(first + i * space, Math.min(route.mid, next - space))
      route.mid = (forward[i] + next) / 2
      // An extremely dense band keeps full names on hover rather than stacking text.
      if (vertical) route.labelWidth = Math.floor(space - 6)
      else if (space < 26) route.labelWidth = 0
    }
  }
  const wires = routes.map(({ link, a, b, mid, labelWidth, trunk }) => {
    const start = u(link.from) + depth
    const end = u(link.to)
    const half = (start + end) / 2 + trunk * 8
    const track = tracks.get(link)
    let path = 'M' + pos(start, a)
    if (trunk) {
      const tap = trunk > 0 ? start + 16 : end - 16
      const turn = Math.sign(b - a) * Math.min(7, Math.abs(b - a) / 2)
      path += ' L' + pos(tap - 7, a) + ' Q' + pos(tap, a) + ' ' + pos(tap, a + turn)
        + ' L' + pos(tap, b - turn) + ' Q' + pos(tap, b) + ' ' + pos(tap + 7, b)
        + ' L' + pos(end, b)
    } else if (track === undefined) {
      const curve = (from: number, to: number, low: number, high: number) =>
        ' C' + pos((from + to) / 2, low) + ' ' + pos((from + to) / 2, high) + ' ' + pos(to, high)
      path += curve(start, half, a, mid) + curve(half, end, mid, b)
    } else {
      // A skip edge travels outside the node layers and enters only through the two gaps.
      mid = inset - (track + 0.5) * lane
      labelWidth = vertical ? lane - 8 : 140
      const offset = 14 + (skips.length - 1 - track) * 4
      const left = start + offset
      const right = end - offset
      path += ' L' + pos(left - 8, a)
        + ' Q' + pos(left, a) + ' ' + pos(left, a - 8)
        + ' L' + pos(left, mid + 8) + ' Q' + pos(left, mid) + ' ' + pos(left + 8, mid)
        + ' L' + pos(right - 8, mid) + ' Q' + pos(right, mid) + ' ' + pos(right, mid + 8)
        + ' L' + pos(right, b - 8) + ' Q' + pos(right, b) + ' ' + pos(right + 8, b)
        + ' L' + pos(end, b)
    }
    return { ...link, path, labelWidth, label: point(half, mid), start: point(start, a), end: point(end, b) }
  })
  return { ...dims, nodeWidth, nodeHeight, coords, wires }
}
