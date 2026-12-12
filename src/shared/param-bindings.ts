import type { ParamSpec } from './types.ts'

function jsonKeys(path: string): (string | number)[] {
  const keys = path.split('.').filter(Boolean).flatMap((part): (string | number)[] => {
    const match = /^([^[\]]+)\[(\d+)\]$/.exec(part)
    return match ? [match[1], Number(match[2])] : [part]
  })
  if (!keys.length || keys.includes('__proto__')) throw new Error('Invalid JSON binding: ' + path)
  return keys
}

function getByJsonPath(obj: unknown, path: string): unknown {
  for (const key of jsonKeys(path)) {
    if (!obj || typeof obj !== 'object' || !Object.hasOwn(obj, key)) return undefined
    obj = (obj as Record<string, unknown>)[key]
  }
  return obj
}

function setByJsonPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const keys = jsonKeys(path)
  let target = root
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i]
    const array = typeof keys[i + 1] === 'number'
    const next = Object.hasOwn(target, key) ? target[key] : undefined
    if (next == null) target[key] = array ? [] : {}
    else if (typeof next !== 'object' || Array.isArray(next) !== array) throw new Error('JSON binding conflicts with an existing value: ' + path)
    target = target[key] as Record<string, unknown>
  }
  target[keys[keys.length - 1]] = value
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
  const before = escapeRegex(format.slice(0, idx)).replace(/ +/g, '\\s+')
  const after = escapeRegex(format.slice(idx + token.length)).replace(/ +/g, '\\s+')
  const re = new RegExp(`^\\s*${before}(.+?)${after}\\s*(?:#.*)?$`)
  const m = re.exec(line)
  return m?.[1]
}

function isCommentLineSkipped(line: string, pattern: string): boolean {
  if (!line.trimStart().startsWith('#')) return false
  const pat = pattern.trimStart()
  return !(pat.startsWith('^\\s*#') || pat.startsWith('^#') || pat.startsWith('#'))
}

function findBoundLine(lines: readonly string[], pattern: string) {
  const re = new RegExp(pattern)
  for (const [index, line] of lines.entries()) {
    if (isCommentLineSkipped(line, pattern)) continue
    const match = re.exec(line)
    if (match) return { index, line, match }
  }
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
    if (!scoped.some((p) => p.binding?.kind === 'json_path')) return content
    const parsed = content.trim() ? JSON.parse(content) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON bindings require an object')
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
    const formattedLine = param.binding.format.replaceAll('{{value}}', () => String(param.value))
    const target = findBoundLine(lines, param.binding.pattern)
    if (!target) {
      lines.push(formattedLine)
      continue
    }
    const trailingComment = /\s+(#.*)$/.exec(target.line)
    lines[target.index] = trailingComment && !formattedLine.includes('#')
      ? `${formattedLine} ${trailingComment[1]}`
      : formattedLine
  }

  return lines.join(newline).replace(/(?:\r?\n)*$/, newline)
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
    const target = findBoundLine(lines, param.binding.pattern)
    if (!target) return param
    const captured = target.match[1] ?? extractValueFromFormat(target.line, param.binding.format)
    if (captured === undefined) return param

    const nextVal = coerceParamValue(captured, param.type, param.value)
    return nextVal === param.value ? param : { ...param, value: nextVal, modifiedBy: 'user' }
  })
}
