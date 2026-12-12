import assert from 'node:assert/strict'
import test from 'node:test'
import { bindingTargets, maxPreviewChars, previewBoundFile, sourceChanges } from '../src/client/param-review.ts'
import type { ParamSpec } from '../src/shared/types.ts'

const file = { id: 'a', relativePath: 'run.in', absolutePath: 'C:/demo/run.in', format: 'script', sha256: 'a' } as const
const json = { ...file, id: 'b', relativePath: 'data.json', absolutePath: 'C:/demo/data.json', format: 'json' } as const
const temp: ParamSpec = { key: 'temp', label: '温度', type: 'number', tier: 1, value: 300, fileRef: file.id,
  binding: { kind: 'line_regex', pattern: '^temp ', format: 'temp {{value}}' } }
const jsonTemp: ParamSpec = { ...temp, fileRef: undefined, binding: { kind: 'json_path', path: 'runs[0].temp' } }

test('Review lists only compatible binding targets, respecting fileRef and unscoped parameters', () => {
  const files = [file, json, { ...file, id: 'extra' }]
  assert.deepEqual(bindingTargets(files, temp), [file])
  assert.deepEqual(bindingTargets(files, jsonTemp), [json])
  assert.deepEqual(bindingTargets(files, { ...temp, binding: undefined }), [])
  assert.deepEqual(bindingTargets(files, { ...temp, fileRef: 'absent' }), [])
  assert.deepEqual(bindingTargets(files, { ...temp, fileRef: undefined }), [file, files[2]])
})

test('Preview uses the real writer rules for comments, file aliases and CRLF without mutating parameters', () => {
  const alias = { ...file, id: 'same' }
  const steps: ParamSpec = { ...temp, key: 'steps', value: 40, fileRef: alias.id,
    binding: { kind: 'line_regex', pattern: '^run ', format: 'run {{value}}' } }
  const before = '# temp 200\r\ntemp 300 # K\r\nrun 40\r\n'
  const after = previewBoundFile(before, file, [file, alias, json], [temp, steps], { temp: 800, steps: 60 })
  assert.equal(after, '# temp 200\r\ntemp 800 # K\r\nrun 60\r\n')
  assert.equal(temp.value, 300)
  assert.equal(steps.value, 40)
  assert.deepEqual(sourceChanges(before, after).rows.map((r) => [r.kind, r.line]), [
    ['remove', 2], ['remove', 3], ['add', 2], ['add', 3],
  ])
})

test('JSON preview shows exact reformatted lines and rejects invalid JSON instead of guessing a line', () => {
  const before = '{"runs":[{"temp":300}]}\n'
  const after = previewBoundFile(before, json, [json], [jsonTemp], { temp: 650 })
  assert.deepEqual(sourceChanges(before, after).rows.find((row) => row.text.includes('650')),
    { kind: 'add', line: 4, text: '      "temp": 650' })
  assert.throws(() => previewBoundFile('{', json, [json], [jsonTemp], { temp: 650 }))
})

test('Source changes align insertions and deletions across untouched lines and identify EOL-only changes', () => {
  assert.deepEqual(sourceChanges('a\nb\nc\nd\n', 'z\na\nb\nd\n').rows, [
    { kind: 'add', line: 1, text: 'z' }, { kind: 'remove', line: 3, text: 'c' },
  ])
  assert.deepEqual(sourceChanges('', 'first\n').rows, [{ kind: 'add', line: 1, text: 'first' }])
  assert.deepEqual(sourceChanges('\n', '').rows, [{ kind: 'remove', line: 1, text: '' }])
  assert.match(sourceChanges('a\r\nb', 'a\nb').note, /换行/)
  assert.match(sourceChanges('a\n', 'a').note, /换行/)
  assert.equal(sourceChanges('a', 'a').rows.length, 0)
})

test('Large source previews bound the number of displayed lines and alignment work', () => {
  const limited = sourceChanges('a\n'.repeat(50), 'b\n'.repeat(50))
  assert.equal(limited.rows.length, 40)
  assert.match(limited.note, /40/)
  assert.match(sourceChanges('a\n'.repeat(500), 'b\n'.repeat(500)).note, /范围过大/)
  assert.match(sourceChanges('a'.repeat(maxPreviewChars + 1), 'b').note, /文件过大/)
})
