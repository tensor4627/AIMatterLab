import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JobService } from '../src/jobs/service.ts'
import type { SshManager } from '../src/ssh/transport.ts'
import type { ParamSpec } from '../src/shared/types.ts'
import { StateDatabase } from '../src/storage/db.ts'
import { applyParamsToFile, parseParamsFromFile, safeResolveContained, sha256Text, topoSortNodes } from '../src/workflows/concrete-sync.ts'
import { FileConflictError, WorkflowService } from '../src/workflows/service.ts'

test('line_regex bidirectional sync preserves comments and unmapped directives for GPUMD run.in', () => {
  const initialRunIn = [
    '# Equilibrium NVT stage',
    'potential nep.txt',
    'velocity 300',
    'ensemble nvt_mttk temp 300 300 tperiod 100',
    'time_step 1.0',
    'dump_thermo 100',
    'run 10000',
    '',
  ].join('\n')

  const params: ParamSpec[] = [
    {
      key: 'dt',
      label: 'Time Step',
      tier: 1,
      type: 'number',
      value: 0.5,
      unit: 'fs',
      fileRef: 'run_in',
      binding: { kind: 'line_regex', pattern: '^\\s*time_step\\s+([^\\s#]+)', format: 'time_step {{value}}' },
    },
    {
      key: 'steps',
      label: 'Steps',
      tier: 1,
      type: 'number',
      value: 20000,
      fileRef: 'run_in',
      binding: { kind: 'line_regex', pattern: '^\\s*run\\s+([^\\s#]+)', format: 'run {{value}}' },
    },
  ]

  const updated = applyParamsToFile(initialRunIn, params, 'key_value', 'run_in')
  assert.match(updated, /^# Equilibrium NVT stage/m)
  assert.match(updated, /^potential nep\.txt$/m)
  assert.match(updated, /^time_step 0\.5$/m)
  assert.match(updated, /^run 20000$/m)

  // User edits run.in directly
  const handEdited = updated.replace('run 20000', 'run 50000').replace('time_step 0.5', 'time_step 2')
  const parsed = parseParamsFromFile(handEdited, params, 'key_value', 'run_in')
  assert.equal(parsed.find((p) => p.key === 'dt')?.value, 2)
  assert.equal(parsed.find((p) => p.key === 'steps')?.value, 50000)
})

test('json_path bidirectional sync updates nested HotPP JSON config', () => {
  const initialJson = JSON.stringify({
    cutoff: 5.0,
    Train: { maxEpoch: 50, Optimizer: { learningRate: 0.01 } },
    customTag: 'keep-me',
  }, null, 2)

  const params: ParamSpec[] = [
    {
      key: 'cutoff',
      label: 'Cutoff',
      tier: 1,
      type: 'number',
      value: 6.0,
      fileRef: 'cfg',
      binding: { kind: 'json_path', path: 'cutoff' },
    },
    {
      key: 'lr',
      label: 'Learning Rate',
      tier: 2,
      type: 'number',
      value: 0.002,
      fileRef: 'cfg',
      binding: { kind: 'json_path', path: 'Train.Optimizer.learningRate' },
    },
  ]

  const updated = applyParamsToFile(initialJson, params, 'json', 'cfg')
  const obj = JSON.parse(updated) as Record<string, any>
  assert.equal(obj.cutoff, 6)
  assert.equal(obj.Train.Optimizer.learningRate, 0.002)
  assert.equal(obj.customTag, 'keep-me')

  obj.Train.Optimizer.learningRate = 0.005
  const parsed = parseParamsFromFile(JSON.stringify(obj), params, 'json', 'cfg')
  assert.equal(parsed.find((p) => p.key === 'lr')?.value, 0.005)
})

test('WorkflowService materializes concrete files, detects cycles, and enforces SHA-256 concurrency', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-wf-'))
  const ws = join(dir, 'workspace')
  try {
    const db = new StateDatabase(join(dir, 'data'))
    const svc = new WorkflowService(db)

    // Cycle detection
    assert.throws(() => {
      topoSortNodes(
        [
          { id: 'a', label: 'A', toolId: 't', toolName: 'T', resourceId: 'local', command: 'echo', inputs: [], outputs: [], params: [], concreteFiles: [], status: 'ready' },
          { id: 'b', label: 'B', toolId: 't', toolName: 'T', resourceId: 'local', command: 'echo', inputs: [], outputs: [], params: [], concreteFiles: [], status: 'ready' },
        ],
        [
          { id: 'e1', fromNodeId: 'a', fromPort: 'o', toNodeId: 'b', toPort: 'i' },
          { id: 'e2', fromNodeId: 'b', fromPort: 'o', toNodeId: 'a', toPort: 'i' },
        ],
      )
    }, /cycle/i)

    const wf = svc.upsertWorkflow({
      id: 'wf-test',
      sessionId: 'sess-1',
      workspaceRoot: ws,
      title: 'GPUMD Equilibration',
      nodes: [
        {
          id: 'n1',
          label: 'NVT Equilibration',
          toolId: 'gpumd.md',
          toolName: 'GPUMD',
          command: 'gpumd',
          params: [
            {
              key: 'steps',
              label: 'Steps',
              tier: 1,
              type: 'number',
              value: 5000,
              fileRef: 'run_in',
              binding: { kind: 'line_regex', pattern: '^\\s*run\\s+(\\S+)', format: 'run {{value}}' },
            },
          ],
          concreteFiles: [
            { id: 'run_in', label: 'run.in', relativePath: 'run.in', format: 'key_value', content: 'potential nep.txt\nrun 1000\n' },
          ],
        },
      ],
    })

    const filePath = wf.nodes[0].concreteFiles[0].absolutePath
    assert.match(readFileSync(filePath, 'utf8'), /run 5000/)

    // Form update -> disk sync
    const wf2 = svc.updateNodeParams('wf-test', 'n1', { steps: 12000 })
    assert.match(readFileSync(filePath, 'utf8'), /run 12000/)

    // Direct file edit with stale sha fails
    const currentSha = wf2.nodes[0].concreteFiles[0].sha256
    assert.throws(() => {
      svc.saveConcreteFile('wf-test', 'n1', 'run_in', 'potential nep.txt\nrun 99999\n', 'deadbeef')
    }, /changed on disk/i)

    // Direct file edit with current sha reverse-syncs param
    const saved = svc.saveConcreteFile('wf-test', 'n1', 'run_in', 'potential nep.txt\nrun 88888\n', currentSha)
    assert.equal(saved.workflow.nodes[0].params[0].value, 88888)
    assert.equal(saved.workflow.nodes[0].params[0].modifiedBy, 'user')

    // Commented lines are skipped while active directives update cleanly
    const commentedRunIn = '# run 999\npotential nep.txt\nrun 100\n#SBATCH --partition=gpu\n'
    const withComment = applyParamsToFile(commentedRunIn, [
      { key: 'steps', label: 'Steps', tier: 1, type: 'number', value: 250, fileRef: 'run_in', binding: { kind: 'line_regex', pattern: '^\\s*run\\s+(\\S+)', format: 'run {{value}}' } },
      { key: 'part', label: 'Partition', tier: 2, type: 'string', value: 'v100', fileRef: 'run_in', binding: { kind: 'line_regex', pattern: '^#SBATCH\\s+--partition=(\\S+)', format: '#SBATCH --partition={{value}}' } },
    ], 'key_value', 'run_in')
    assert.match(withComment, /^# run 999$/m)
    assert.match(withComment, /^run 250$/m)
    assert.match(withComment, /^#SBATCH --partition=v100$/m)

    // External disk modification triggers FileConflictError on updateNodeParams until synced
    writeFileSync(filePath, 'potential nep.txt\nrun 77777\n', 'utf8')
    assert.throws(() => svc.updateNodeParams('wf-test', 'n1', { steps: 33333 }), FileConflictError)
    const synced = svc.syncNodeFilesFromDisk('wf-test', 'n1')
    assert.equal(synced.nodes[0].params[0].value, 77777)

    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('multi-file parameter saves leave files and revision intact on conflict or persistence failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-wf-multi-'))
  const db = new StateDatabase(join(dir, 'data'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const service = new WorkflowService(db)
  const fileIds = ['alpha', 'beta']
  const initial = service.upsertWorkflow({
    id: 'fixture', sessionId: 'fixture-session', workspaceRoot: join(dir, 'workspace'), title: 'Fixture',
    nodes: [{
      id: 'node', label: 'Fixture', toolId: 'mock', toolName: 'Mock', command: 'true',
      params: fileIds.map((key): ParamSpec => ({
        key, label: key, tier: 1, type: 'number', value: 1, fileRef: key,
        binding: { kind: 'json_path', path: 'steps' },
      })),
      concreteFiles: fileIds.map((id) => ({ id, label: id, relativePath: `${id}.json`, format: 'json', content: '{}' })),
    }],
  })
  const [first, second] = initial.nodes[0].concreteFiles.map((file) => file.absolutePath)
  const firstOriginal = readFileSync(first, 'utf8')
  const node = initial.nodes[0]
  const changed = { ...node, params: node.params.map((p) => ({ ...p, value: 99 })) }
  for (const invalid of [
    { ...initial, nodes: [changed, changed] },
    ...(process.platform === 'win32' ? [{ ...initial, nodes: [changed, { ...changed, id: 'NODE' }] }] : []),
    { ...initial, nodes: [changed], edges: [{ id: 'edge', fromNodeId: node.id, fromPort: '', toNodeId: node.id, toPort: '' }] },
    { ...initial, nodes: [{ ...changed, id: '../other' }] },
    { ...initial, nodes: [changed], sessionId: 'other' },
  ]) {
    assert.throws(() => service.upsertWorkflow(invalid))
    assert.equal(readFileSync(first, 'utf8'), firstOriginal)
    assert.equal(db.getWorkflow(initial.id)?.revision, initial.revision)
  }
  const externalEdit = '{"steps":7,"comment":"external edit"}\n'
  writeFileSync(second, externalEdit, 'utf8')

  assert.throws(() => service.updateNodeParams('fixture', 'node', { alpha: 2, beta: 2 }), {
    name: 'FileConflictError', fileId: 'beta',
  })
  assert.equal(readFileSync(first, 'utf8'), firstOriginal)
  assert.equal(readFileSync(second, 'utf8'), externalEdit)
  assert.equal(db.getWorkflow('fixture')?.revision, initial.revision)

  assert.equal(service.readConcreteFile(initial.id, 'node', 'beta').file.sha256, sha256Text(externalEdit))
  assert.throws(() => service.upsertWorkflow({ ...initial, nodes: [changed] }), FileConflictError)
  const jobs = new JobService(db, {} as SshManager, () => {})
  try {
    await assert.rejects(jobs.submitJob({ sessionId: initial.sessionId, workflowId: initial.id, kind: 'workflow' }), /beta.json.*磁盘/)
    assert.deepEqual(db.listJobs(), [])
  } finally { jobs.stop() }
  const synced = service.syncNodeFilesFromDisk('fixture', 'node')
  const fail = t.mock.method(db, 'upsertWorkflow', () => { throw new Error('fixture database write failure') })
  for (const write of [
    () => service.updateNodeParams('fixture', 'node', { alpha: 2, beta: 2 }),
    () => service.saveConcreteFile(initial.id, 'node', 'beta', '{"steps":3}'),
    () => service.upsertWorkflow({ ...initial, nodes: [changed] }),
  ]) assert.throws(write, /fixture database write failure/)
  assert.equal(readFileSync(first, 'utf8'), firstOriginal)
  assert.equal(readFileSync(second, 'utf8'), externalEdit)
  assert.equal(db.getWorkflow('fixture')?.revision, synced.revision)
  fail.mock.restore()

  const saved = service.updateNodeParams('fixture', 'node', { alpha: 2, beta: 2 }, 'user', { expectedValues: { alpha: 1, beta: 7 } })
  assert.equal(saved.revision, synced.revision + 1)
  assert.equal(JSON.parse(readFileSync(first, 'utf8')).steps, 2)
  assert.deepEqual(JSON.parse(readFileSync(second, 'utf8')), { steps: 2, comment: 'external edit' })
})

test('workspace paths reject aliases outside the node and JSON editing never silently replaces invalid input', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aml-path-'))
  const db = new StateDatabase(join(root, 'db'))
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  mkdirSync(join(root, 'node'))
  symlinkSync(join(root, 'db'), join(root, 'node', 'link'), 'junction')
  for (const path of ['../file', '/file', 'C:\\file', 'link/file']) {
    assert.throws(() => safeResolveContained(join(root, 'node'), path))
  }
  const param: ParamSpec = {
    key: 'n', type: 'number', label: 'n', tier: 1, value: 3, binding: { kind: 'json_path', path: 'data[0].n' },
  }
  for (const invalid of ['{', '[]', '{"data":"external"}']) assert.throws(() => applyParamsToFile(invalid, [param], 'json'))
  assert.throws(() => applyParamsToFile('{}', [{ ...param, binding: { kind: 'json_path', path: '__proto__.n' } }], 'json'))
  const item: ParamSpec = { ...param, type: 'string', value: '$&', binding: { kind: 'line_regex', pattern: '^arg ', format: 'arg {{value}}' } }
  assert.equal(applyParamsToFile('arg before\r\n', [item], 'text'), 'arg $&\r\n')
  const empty = new WorkflowService(db).upsertWorkflow({
    id: 'empty', sessionId: 'fixture', workspaceRoot: root, title: 'Empty',
    nodes: [{ id: 'n', toolId: 't', toolName: 'tool', command: 'true', label: 'node',
      concreteFiles: [{ id: 'empty', label: 'empty', relativePath: 'empty', format: 'text', content: '' }] }],
  })
  assert.ok(existsSync(empty.nodes[0].concreteFiles[0].absolutePath))
})
