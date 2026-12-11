import { createHash } from 'node:crypto'
import { resolve, sep } from 'node:path'
import type { ParamSpec, WorkflowEdge, WorkflowNode } from '../shared/types.ts'

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function safeResolveContained(rootDir: string, relPath: string): string {
  const cleanRel = relPath.replaceAll('\\', '/').replace(/^\/+/, '')
  const rootAbs = resolve(rootDir)
  const targetAbs = resolve(rootAbs, cleanRel)
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + sep)) {
    throw new Error(`Path escapes workflow directory: ${relPath}`)
  }
  return targetAbs
}

export function topoSortNodes(
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
): WorkflowNode[] {
  const byId = new Map<string, WorkflowNode>()
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()

  for (const node of nodes) {
    if (byId.has(node.id)) {
      throw new Error(`Duplicate workflow node id: ${node.id}`)
    }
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

function getByJsonPath(obj: unknown, path: string): unknown {
  const parts = path.split('.').filter(Boolean)
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined
    const match = /^([^\[\]]+)\[(\d+)\]$/.exec(part)
    if (match) {
      const rec = cur as Record<string, unknown>
      const arr = rec[match[1]]
      if (!Array.isArray(arr)) return undefined
      cur = arr[Number(match[2])]
    } else {
      cur = (cur as Record<string, unknown>)[part]
    }
  }
  return cur
}

function setByJsonPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.').filter(Boolean)
  if (parts.length === 0) return
  let cur: Record<string, unknown> = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]
    const match = /^([^\[\]]+)\[(\d+)\]$/.exec(part)
    if (match) {
      const arr = Array.isArray(cur[match[1]]) ? (cur[match[1]] as unknown[]) : []
      cur[match[1]] = arr
      const idx = Number(match[2])
      if (!arr[idx] || typeof arr[idx] !== 'object') {
        arr[idx] = {}
      }
      cur = arr[idx] as Record<string, unknown>
    } else {
      if (!cur[part] || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
        cur[part] = {}
      }
      cur = cur[part] as Record<string, unknown>
    }
  }
  const last = parts[parts.length - 1]
  const lastMatch = /^([^\[\]]+)\[(\d+)\]$/.exec(last)
  if (lastMatch) {
    const arr = Array.isArray(cur[lastMatch[1]]) ? (cur[lastMatch[1]] as unknown[]) : []
    cur[lastMatch[1]] = arr
    arr[Number(lastMatch[2])] = value
  } else {
    cur[last] = value
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function coerceParamValue(raw: string, type: ParamSpec['type'], fallback: ParamSpec['value']): ParamSpec['value'] {
  const trimmed = raw.trim()
  if (type === 'number') {
    const num = Number(trimmed)
    return Number.isFinite(num) ? num : fallback
  }
  if (type === 'boolean') {
    if (/^(true|yes|1|on)$/i.test(trimmed)) return true
    if (/^(false|no|0|off)$/i.test(trimmed)) return false
    return fallback
  }
  return trimmed.replace(/^["'](.*)["']$/, '$1')
}

function extractValueFromFormat(line: string, format: string): string | undefined {
  const token = '{{value}}'
  const idx = format.indexOf(token)
  if (idx < 0) return undefined
  const before = escapeRegex(format.slice(0, idx)).replace(/\\ +/g, '\\s+')
  const after = escapeRegex(format.slice(idx + token.length)).replace(/\\ +/g, '\\s+')
  const re = new RegExp(`^\\s*${before}(.+?)${after}\\s*(?:#.*)?$`)
  const m = re.exec(line)
  return m?.[1]
}

function isCommentLineSkipped(line: string, pattern: string): boolean {
  if (!line.trimStart().startsWith('#')) return false
  const pat = pattern.trimStart()
  return !(pat.startsWith('^\\s*#') || pat.startsWith('^#') || pat.startsWith('#'))
}

export function applyParamsToFile(
  content: string,
  params: readonly ParamSpec[],
  fileFormat: 'json' | 'key_value' | 'script' | 'text',
  fileId?: string,
): string {
  const scoped = params.filter((p) => p.binding && (!fileId || !p.fileRef || p.fileRef === fileId))
  if (scoped.length === 0) return content

  if (fileFormat === 'json') {
    let parsed: Record<string, unknown>
    try {
      const raw = content.trim() ? JSON.parse(content) : {}
      parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    } catch {
      parsed = {}
    }
    for (const param of scoped) {
      if (param.binding?.kind === 'json_path') {
        setByJsonPath(parsed, param.binding.path, param.value)
      }
    }
    return JSON.stringify(parsed, null, 2) + '\n'
  }

  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.length > 0 ? content.split(/\r?\n/) : []

  for (const param of scoped) {
    if (param.binding?.kind !== 'line_regex') continue
    const formattedLine = param.binding.format.replaceAll('{{value}}', String(param.value))
    const lineRe = new RegExp(param.binding.pattern)
    let replaced = false
    for (let i = 0; i < lines.length; i += 1) {
      if (isCommentLineSkipped(lines[i], param.binding.pattern)) continue
      if (lineRe.test(lines[i])) {
        const trailingComment = /\s+(#.*)$/.exec(lines[i])
        const hasCommentInFormat = formattedLine.includes('#')
        lines[i] = trailingComment && !hasCommentInFormat
          ? `${formattedLine} ${trailingComment[1]}`
          : formattedLine
        replaced = true
        break
      }
    }
    if (!replaced) {
      lines.push(formattedLine)
    }
  }

  return lines.join(newline).replace(/\n*$/, '\n')
}

export function parseParamsFromFile(
  content: string,
  params: readonly ParamSpec[],
  fileFormat: 'json' | 'key_value' | 'script' | 'text',
  fileId?: string,
): ParamSpec[] {
  if (fileFormat === 'json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return [...params]
    }
    return params.map((param) => {
      if (param.binding?.kind !== 'json_path' || (fileId && param.fileRef && param.fileRef !== fileId)) {
        return param
      }
      const nextRaw = getByJsonPath(parsed, param.binding.path)
      if (nextRaw === undefined) return param
      const nextVal =
        typeof nextRaw === 'string' || typeof nextRaw === 'number' || typeof nextRaw === 'boolean'
          ? nextRaw
          : JSON.stringify(nextRaw)
      return nextVal === param.value ? param : { ...param, value: nextVal, modifiedBy: 'user' }
    })
  }

  const lines = content.split(/\r?\n/)
  return params.map((param) => {
    if (param.binding?.kind !== 'line_regex' || (fileId && param.fileRef && param.fileRef !== fileId)) {
      return param
    }
    const lineRe = new RegExp(param.binding.pattern)
    const matchedLine = lines.find((line) => !isCommentLineSkipped(line, param.binding!.kind === 'line_regex' ? param.binding!.pattern : '') && lineRe.test(line))
    if (matchedLine === undefined) return param

    const directGroup = lineRe.exec(matchedLine)
    const captured =
      directGroup && directGroup[1] !== undefined
        ? directGroup[1]
        : extractValueFromFormat(matchedLine, param.binding.format)
    if (captured === undefined) return param

    const nextVal = coerceParamValue(captured, param.type, param.value)
    return nextVal === param.value ? param : { ...param, value: nextVal, modifiedBy: 'user' }
  })
}
