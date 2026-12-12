import assert from 'node:assert/strict'
import test from 'node:test'
import { describeDag, layoutDag, relatedBranches, type DiagramNode } from '../src/client/dag-layout.ts'
import type { PortSpec, WorkflowEdge } from '../src/shared/types.ts'

const node = (id: string, inputs: PortSpec[] = [], outputs: PortSpec[] = []): DiagramNode => ({ id, inputs, outputs })
const edge = (fromNodeId: string, toNodeId: string, artifactName?: string, fromPort = '', toPort = ''): WorkflowEdge =>
  ({ id: fromNodeId + '-' + toNodeId, fromNodeId, toNodeId, fromPort, toPort, artifactName })

test('DAG infers external inputs, handoffs and terminal outputs using port names and file names', () => {
  const graph = describeDag([
    node('prep', [{ name: 'structure' }, { name: 'optional', required: false }], [{ name: 'out' }]),
    node('run', [{ name: 'model' }, { name: 'model.xyz' }, { name: 'potential' }, { name: 'seed' }, { name: 'seed' }],
      [{ name: 'energy.csv' }, { name: 'trajectory.xyz' }]),
  ], [edge('prep', 'run', 'model.xyz', 'out', 'model')])
  assert.deepEqual(graph.badges.get('prep'), [{ kind: 'user_input', names: ['structure'] }])
  assert.deepEqual(graph.badges.get('run'), [
    { kind: 'user_input', names: ['potential', 'seed'] },
    { kind: 'target', names: ['energy.csv', 'trajectory.xyz'] },
  ])
  assert.equal(graph.links[0].kind, 'intermediate')
  assert.deepEqual(graph.links[0].names, ['model.xyz'])
})

test('Legacy string ports and missing port arrays render without inventing files', () => {
  const legacy = JSON.parse('[{"id":"start","inputs":["input.xyz",""]},{"id":"script"},{"id":"end","outputs":["report.csv"]}]')
  const graph = describeDag(legacy, [edge('start', 'script'), edge('script', 'end')])
  assert.deepEqual(graph.badges.get('start'), [{ kind: 'user_input', names: ['input.xyz'] }])
  assert.deepEqual(graph.badges.get('script'), [])
  assert.deepEqual(graph.badges.get('end'), [{ kind: 'target', names: ['report.csv'] }])
})

test('Explicit display roles override inference and auxiliary outputs stay neutral', () => {
  const graph = describeDag([
    node('train', [{ name: 'params', required: false, role: 'user_input' }, { name: 'config', role: 'auxiliary' }],
      [{ name: 'model', role: 'target' }, { name: 'checkpoint', role: 'intermediate' }, { name: 'log', role: 'auxiliary' }]),
    node('report', [], [{ name: 'figure', role: 'target' }, { name: 'raw' }]),
    node('archive'),
  ], [edge('train', 'report', 'nep.txt', 'model'), edge('train', 'archive', 'train.log', 'log')])
  assert.deepEqual(graph.badges.get('train'), [
    { kind: 'user_input', names: ['params'] },
    { kind: 'intermediate', names: ['checkpoint'] },
    { kind: 'target', names: ['model'] },
  ])
  assert.deepEqual(graph.badges.get('report'), [{ kind: 'target', names: ['figure'] }])
  assert.equal(graph.links.find((l) => l.to === 'report')?.kind, 'target')
  assert.equal(graph.links.find((l) => l.to === 'archive')?.kind, undefined)
})

test('An unannotated port does not mask the explicit role of its named artifact', () => {
  const graph = describeDag([node('a', [], [{ name: 'out' }, { name: 'result.xyz', role: 'target' }]), node('b')],
    [edge('a', 'b', 'result.xyz', 'out')])
  assert.equal(graph.links[0].kind, 'target')
})

test('Parallel edges share one route and retain every distinct label, even with repeated IDs', () => {
  const files = ['structure.xyz', 'potential.txt', 'structure.xyz']
  const graph = describeDag([node('a'), node('b'), node('c')], [
    ...files.map((file) => edge('a', 'b', file)), edge('b', 'c'), edge('a', 'a'), edge('a', 'missing'),
  ])
  const { wires } = layoutDag(graph, 900, 500)
  assert.equal(wires.length, 2)
  const pair = wires.find((wire) => wire.from === 'a')!
  assert.equal(pair.count, files.length)
  assert.deepEqual(pair.names, [...new Set(files)])
  const dependency = wires.find((wire) => wire.from === 'b')!
  assert.deepEqual(dependency.names, [])
  assert.equal(dependency.kind, undefined)
})

test('Failure focus includes ancestors and descendants without unrelated siblings or side inputs', () => {
  const graph = describeDag([
    node('root'), node('prep'), node('failed'), node('ok'), node('other'),
    node('merge', [{ name: 'side' }], [{ name: 'tmp' }]), node('finish'),
  ], [
    edge('root', 'prep'), edge('prep', 'failed'), edge('prep', 'ok'), edge('failed', 'merge'),
    edge('ok', 'merge'), edge('other', 'merge', 'side'), edge('merge', 'finish', 'tmp'),
  ])
  const focus = relatedBranches(graph.links, ['failed'])
  assert.deepEqual(focus, new Set(['root', 'prep', 'failed', 'merge', 'finish']))
  assert.equal(relatedBranches(graph.links, ['failed', 'other']).has('other'), true)
  const view = layoutDag(graph, 980, 450, focus)
  assert.deepEqual(new Set(view.coords.keys()), focus)
  assert.equal(view.wires.length, 4)
  assert.ok(view.wires.every((w) => focus.has(w.from) && focus.has(w.to)))
  layoutDag(graph, 980, 450, new Set(['merge']))
  assert.deepEqual(graph.badges.get('merge'), [], 'Filtering must not invent a new input or target')
})

test('Unscrambles an inverted branch order without mutating the submitted graph', () => {
  const graph = describeDag(['left', 'right', 'b', 'a'].map((id) => node(id)), [
    edge('left', 'a'), edge('right', 'b'),
  ])
  const original = structuredClone(graph)
  const { coords, vertical } = layoutDag(graph, 1200, 500)
  const offset = (id: string) => coords.get(id)![vertical ? 'x' : 'y']
  assert.ok((offset('left') - offset('right')) * (offset('a') - offset('b')) > 0)
  assert.deepEqual(graph, original)
})

type Layout = ReturnType<typeof layoutDag>
type Point = { x: number; y: number }

function checkGeometry(layout: Layout) {
  const { vertical, coords, wires, width, height, nodeWidth, nodeHeight } = layout
  const forward = (p: Point) => vertical ? p.y : p.x
  const side = (p: Point) => vertical ? p.x : p.y
  const depth = vertical ? nodeHeight : nodeWidth
  const breadth = vertical ? nodeWidth : nodeHeight
  const locations = [...coords.values()]
  for (const [i, p] of locations.entries()) {
    assert.ok(p.x >= 0 && p.y >= 0 && p.x + nodeWidth <= width && p.y + nodeHeight <= height)
    for (const q of locations.slice(i + 1)) {
      assert.ok(Math.abs(p.x - q.x) >= nodeWidth || Math.abs(p.y - q.y) >= nodeHeight, 'node cards overlap')
    }
  }
  for (const wire of wires) {
    const { start, end, label, labelWidth } = wire
    const from = coords.get(wire.from)!
    const to = coords.get(wire.to)!
    assert.equal(forward(start), forward(from) + depth)
    assert.equal(forward(end), forward(to))
    assert.ok(side(start) > side(from) && side(start) < side(from) + breadth)
    assert.ok(side(end) > side(to) && side(end) < side(to) + breadth)
    assert.ok(forward(start) < forward(label) && forward(label) < forward(end))
    assert.ok(label.x >= labelWidth / 2 && label.x + labelWidth / 2 <= width && label.y > 0 && label.y < height)
    assert.ok(locations.every((p) => label.x + labelWidth / 2 <= p.x || label.x - labelWidth / 2 >= p.x + nodeWidth
      || label.y < p.y || label.y > p.y + nodeHeight), 'label overlaps a node')
    assert.doesNotMatch(wire.path, /NaN|Infinity|undefined/)
  }
}

test('Dense parameter sweep keeps each branch label aligned with its own card', () => {
  const points = Array.from({ length: 15 }, (_, i) => 'T' + i)
  const graph = describeDag(['input', ...points, 'final'].map((id) => node(id)),
    points.flatMap((p) => [edge('input', p, 'in-' + p), edge(p, 'final', 'out-' + p)]))
  for (const [width, height] of [[1800, 600], [4500, 650]]) {
    const layout = layoutDag(graph, width, height)
    checkGeometry(layout)
    const axis = layout.vertical ? 'x' : 'y'
    for (const wire of layout.wires) {
      assert.equal(wire.label[axis], (wire.from === 'input' ? wire.end : wire.start)[axis])
    }
  }
})

test('Independent tools fill an available grid without adding dependencies', () => {
  const graph = describeDag(Array.from({ length: 15 }, (_, i) => node('n' + i)), [])
  const view = layoutDag(graph, 860, 680)
  checkGeometry(view)
  assert.equal(view.wires.length, 0)
  assert.ok(new Set([...view.coords.values()].map((p) => p.x)).size > 1)
  assert.ok(new Set([...view.coords.values()].map((p) => p.y)).size > 1)
})

for (const vertical of [false, true]) {
  const [width, height] = vertical ? [650, 1500] : [1800, 580]
  const side = (p: Point) => vertical ? p.x : p.y

  test('Split, join and bypass lanes stay distinct in ' + (vertical ? 'portrait' : 'landscape'), () => {
    const nodes = ['start', 'a', 'b', 'join', 'end'].map((id) => node(id))
    const graph = describeDag(nodes, [
      edge('start', 'a', 'a.in'), edge('start', 'b', 'b.in'), edge('a', 'join', 'a.xyz'), edge('b', 'join', 'b.xyz'),
      edge('join', 'end', 'out'), edge('start', 'join', 'first.dat'), edge('start', 'end', 'second.dat'),
    ])
    const layout = layoutDag(graph, width, height)
    assert.equal(layout.vertical, vertical)
    checkGeometry(layout)
    const outgoing = layout.wires.filter((w) => w.from === 'start')
    const incoming = layout.wires.filter((w) => w.to === 'join')
    assert.equal(new Set(outgoing.map((w) => side(w.start))).size, outgoing.length)
    assert.equal(new Set(incoming.map((w) => side(w.end))).size, incoming.length)
    const skips = outgoing.filter((w) => w.to === 'join' || w.to === 'end')
    assert.equal(new Set(skips.map((w) => side(w.label))).size, 2)
    const tracks = [...layout.coords.values()].map(side)
    const low = Math.min(...tracks)
    const high = Math.max(...tracks) + (vertical ? layout.nodeWidth : layout.nodeHeight)
    for (const w of skips) {
      assert.ok(side(w.label) < low || side(w.label) > high, 'bypass must run outside occupied layers')
    }
  })

  test('Crossing labels use separate places in ' + (vertical ? 'portrait' : 'landscape'), () => {
    const left = ['a', 'b', 'c']
    const right = ['x', 'y', 'z']
    const graph = describeDag(['start', ...left, ...right, 'end'].map((id) => node(id)), [
      ...left.map((id) => edge('start', id)),
      ...left.flatMap((a) => right.map((b) => edge(a, b, a + '-' + b + '.xyz'))),
      ...right.map((id) => edge(id, 'end')),
    ])
    const layout = layoutDag(graph, width, height)
    assert.equal(layout.vertical, vertical)
    checkGeometry(layout)
    const band = layout.wires.filter((w) => left.includes(w.from) && w.labelWidth > 0)
    assert.ok(band.length > 1)
    for (const [i, a] of band.entries()) {
      for (const b of band.slice(i + 1)) {
        const distance = Math.abs(side(a.label) - side(b.label))
        assert.ok(vertical ? distance >= (a.labelWidth + b.labelWidth) / 2 : distance > 0, 'overlapping captions')
      }
    }
  })
}
