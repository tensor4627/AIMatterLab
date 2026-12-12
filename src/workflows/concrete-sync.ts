import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import type { WorkflowEdge, WorkflowNode } from '../shared/types.ts'
export { applyParamsToFile, parseParamsFromFile } from '../shared/param-bindings.ts'

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function safeResolveContained(rootDir: string, relPath: string): string {
  const parts = relPath.split(/[\\/]/)
  if (!parts[0] || parts.includes('..') || /[:\0\r\n]/.test(relPath) || !parts.some((p) => p && p !== '.')) {
    throw new Error('Path escapes workflow directory or is empty: ' + relPath)
  }
  let path = resolve(rootDir)
  for (const part of parts) {
    if (!part || part === '.') continue
    if (process.platform === 'win32' && /[. ]$/.test(part)) throw new Error('Invalid Windows path: ' + relPath)
    path = resolve(path, part)
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Workflow path crosses a link: ' + relPath)
  }
  return path
}

export function topoSortNodes(
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
): WorkflowNode[] {
  const byId = new Map<string, WorkflowNode>()
  const folders = new Set<string>()
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()

  for (const node of nodes) {
    const folder = process.platform === 'win32' ? node.id.toLowerCase() : node.id
    if (folders.has(folder)) {
      throw new Error(`Duplicate workflow node id: ${node.id}`)
    }
    folders.add(folder)
    byId.set(node.id, node)
    inDegree.set(node.id, 0)
    adj.set(node.id, [])
  }

  for (const edge of edges) {
    if (!byId.has(edge.fromNodeId) || !byId.has(edge.toNodeId)) {
      throw new Error(`Edge ${edge.id} references missing node (${edge.fromNodeId} -> ${edge.toNodeId})`)
    }
    if (edge.fromNodeId === edge.toNodeId) {
      throw new Error(`Self-loop detected on node ${edge.fromNodeId}`)
    }
    adj.get(edge.fromNodeId)!.push(edge.toNodeId)
    inDegree.set(edge.toNodeId, (inDegree.get(edge.toNodeId) ?? 0) + 1)
  }

  const queue: string[] = []
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id)
  }

  const ordered: WorkflowNode[] = []
  while (queue.length > 0) {
    const id = queue.shift()!
    ordered.push(byId.get(id)!)
    for (const next of adj.get(id)!) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1
      inDegree.set(next, nextDeg)
      if (nextDeg === 0) queue.push(next)
    }
  }

  if (ordered.length !== nodes.length) {
    throw new Error('Workflow graph contains a cycle and cannot be executed as a DAG')
  }
  return ordered
}
