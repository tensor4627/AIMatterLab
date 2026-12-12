import { applyParamsToFile } from '../shared/param-bindings.ts'
import type { ConcreteFileRef, ParamSpec } from '../shared/types.ts'

export type ParamValues = Record<string, ParamSpec['value']>

type BindingFile = Pick<ConcreteFileRef, 'id' | 'absolutePath' | 'relativePath' | 'format' | 'sha256'>

// Match the service's fileRef scope, including unscoped bindings and file aliases.
export function bindingTargets<T extends BindingFile>(files: readonly T[], param: ParamSpec) {
  const kind = param.binding?.kind
  return files.filter((file) => (!param.fileRef || file.id === param.fileRef) &&
    (file.format === 'json' ? kind === 'json_path' : kind === 'line_regex'))
}

export function previewBoundFile(content: string, file: BindingFile, files: readonly BindingFile[], params: readonly ParamSpec[], drafts: ParamValues) {
  const next = params.map((p) => Object.hasOwn(drafts, p.key) ? { ...p, value: drafts[p.key] } : p)
  for (const ref of files) {
    if ((ref.absolutePath || ref.relativePath) === (file.absolutePath || file.relativePath)) {
      content = applyParamsToFile(content, next, ref.format, ref.id)
    }
  }
  return content
}

interface Row {
  readonly kind: 'remove' | 'add'
  readonly line: number
  readonly text: string
}

export const maxPreviewChars = 1_000_000

// Use 1-based positions in the original and proposed files respectively.
// Strip shared margins before alignment. Bound both working memory and rendered rows.
export function sourceChanges(before: string, after: string): { rows: Row[]; note: string } {
  const rows: Row[] = []
  if (before === after) return { rows, note: '文件内容无变化' }
  if (Math.max(before.length, after.length) > maxPreviewChars) return { rows, note: '文件过大，暂不逐行预览' }
  const lines = (s: string) => s ? s.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n') : []
  const a = lines(before)
  const b = lines(after)
  let start = 0
  let endA = a.length
  let endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }

  const n = endA - start
  const m = endB - start
  if (!n && !m) return { rows, note: '仅换行符或文件末尾换行发生变化' }
  if ((n + 1) * (m + 1) > 250_000) {
    return { rows, note: `从第 ${start + 1} 行开始变化，范围过大，暂不逐行预览` }
  }
  const lcs = new Uint16Array((n + 1) * (m + 1))
  const at = (i: number, j: number) => i * (m + 1) + j
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[at(i, j)] = a[start + i] === b[start + j]
        ? 1 + lcs[at(i + 1, j + 1)]
        : Math.max(lcs[at(i + 1, j)], lcs[at(i, j + 1)])
    }
  }
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) { i++; j++; continue }
    if (rows.length === 40) return { rows, note: '仅显示前 40 行改动' }
    if (j === m || (i < n && lcs[at(i + 1, j)] >= lcs[at(i, j + 1)])) {
      rows.push({ kind: 'remove', line: start + i + 1, text: a[start + i++] })
    } else {
      rows.push({ kind: 'add', line: start + j + 1, text: b[start + j++] })
    }
  }
  const eol = before.includes('\r\n') !== after.includes('\r\n') || before.endsWith('\n') !== after.endsWith('\n')
  return { rows, note: before && after && eol ? '文件换行方式也有变化' : '' }
}
