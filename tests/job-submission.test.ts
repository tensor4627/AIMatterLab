import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildBatchedDagSubmitCommand, buildBatchedPollCommand, buildLsfHeader, buildSlurmHeader, buildStopJobCommand, parseBatchedPollOutput, parseReconcileOutput } from '../src/jobs/scripts.ts'
import { JobService, aggregateWorkflowJobStatus } from '../src/jobs/service.ts'
import { isActiveJobStatus, isJobInProgress, jobSortTier } from '../src/shared/job-sort.ts'
import type { AimlabEvent, JobNodeState, JobRecord, WorkflowRecord } from '../src/shared/types.ts'
import { tarUploadArgs, type SshManager } from '../src/ssh/transport.ts'
import { StateDatabase } from '../src/storage/db.ts'

const now = '2026-12-11T00:00:00Z'

test('SSH staging failure is definite, but loss after calling submit stays unknown and cannot be retried', async (t) => {
  for (const kind of ['custom', 'workflow'] as const) {
    await t.test(kind, async (t) => {
      let stageFails = true
      const schedulerCommands: string[] = []
      const events: AimlabEvent[] = []
      const ssh = {
        async transfer(_resourceId: string, opts: { localPath: string; remotePath: string }) {
          const dirs = kind === 'workflow' ? ['模拟 甲', 'n2'] : ['']
          for (const dir of dirs) {
            const script = readFileSync(join(opts.localPath, dir, 'job.slurm'), 'utf8')
            assert.match(script, /echo sample/)
            assert.match(script, /^#SBATCH --job-name=[a-zA-Z0-9_.-]+$/m)
            assert.match(script, /^#SBATCH --comment=aimlab:[a-zA-Z0-9_.-]+$/m)
            assert.match(script, /^#SBATCH --qos=high$/m)
            assert.match(script, /^#SBATCH --reservation=once$/m)
            assert.match(script, /^#SBATCH --exclusive$/m)
            assert.doesNotMatch(script, /--qos=normal|--reservation=other/)
          }
          assert.match(opts.remotePath, /^~\/fixture\/aimatterlab-runs\/job-/)
          if (stageFails) throw new Error('fixture transfer truncated')
          return { ok: true, method: 'fixture' }
        },
        async exec(_resourceId: string, command: string) {
          schedulerCommands.push(command)
          throw new Error('fixture connection closed after submission began')
        },
      }
      const { root, db, jobs } = localFixture(t, ssh, (e) => events.push(e))
      db.upsertResource({
        ...db.getResource('cluster')!,
        schedulerDefaults: { qos: 'normal', slurmOptions: { reservation: 'other', exclusive: true } },
      })
      const workflow: WorkflowRecord = {
        id: 'wf-fixture', sessionId: 'test', workspaceRoot: root, title: 'Fixture DAG', revision: 1,
        nodes: ['模拟 甲', 'n2'].map((id) => ({
          id, label: id, toolId: 'fixture', toolName: 'fixture', resourceId: 'cluster', command: 'echo sample',
          inputs: [{ name: 'in' }], outputs: [{ name: 'out', role: id === 'n2' ? 'target' : 'intermediate' }],
          params: [], concreteFiles: [], status: 'ready',
        })),
        edges: [{ id: 'e', fromNodeId: '模拟 甲', fromPort: 'out', toNodeId: 'n2', toPort: 'in' }],
        annotations: [], createdAt: now, updatedAt: now,
      }
      db.upsertWorkflow(workflow)
      const input = {
        sessionId: 'test', kind, command: 'echo sample', resourceId: 'cluster', workflowId: workflow.id,
        qos: 'high', slurmOptions: { reservation: 'once' },
      }
      const failed = await jobs.submitJob(input)
      if (kind === 'workflow') {
        assert.equal(db.getJob(failed.id)?.workflowRevision, workflow.revision)
        assert.equal(db.getJob(failed.id)?.nodes[1].ports?.outputs[0].role, 'target')
        assert.deepEqual(failed.nodes[0].outputs, ['out'])
      }
      assert.equal(db.getJob(failed.id)?.qos, 'high')
      assert.deepEqual(db.getJob(failed.id)?.slurmOptions, { reservation: 'once' })
      assert.equal(db.getResource('cluster')?.schedulerDefaults?.qos, 'normal')
      assert.equal(schedulerCommands.length, 0)
      assert.equal(db.getJob(failed.id)?.status, 'failed')
      assert.ok(failed.nodes.every((n) => n.status === 'failed' && !n.schedulerJobId))
      assert.match(failed.errorSummary ?? '', /未调用调度提交.*fixture transfer truncated/)
      assert.ok(events.some((e) => e.type === 'job.alert' && e.jobId === failed.id && e.status === 'failed'))

      await assert.rejects(jobs.controlJob(failed.id, 'invalid' as 'retry'), /不支持/)
      stageFails = false
      const unknown = kind === 'custom' ? await jobs.controlJob(failed.id, 'retry') : await jobs.submitJob(input)
      assert.equal(schedulerCommands.length, 1)
      assert.equal(unknown.status, 'unknown')
      assert.match(schedulerCommands[0], /cd "\$HOME"/)
      assert.match(unknown.errorSummary ?? '', /提交回执待核对/)
      await assert.rejects(jobs.controlJob(unknown.id, 'retry', unknown.nodes[0].nodeId), /不能重试/)
      assert.equal(schedulerCommands.length, 1)
    })
  }
})

test('upload and recover never double-dispatch a DAG and retry cannot strand existing dependency IDs', async (t) => {
  const hold = deferred<void>()
  const calls: string[] = []
  const { root, db, jobs } = localFixture(t, {
    getStatus: () => ({ state: 'connected' }),
    async transfer() { calls.push('upload'); if (calls.length === 1) await hold.promise },
    async exec() { calls.push('submit'); return sshResult('sbatch: warning: site policy\n{"a":"41","b":"42"}\n') },
  })
  db.upsertWorkflow({
    id: 'batch', sessionId: 'test', workspaceRoot: root, title: 'Batch', revision: 1,
    nodes: ['a', 'b'].map((id) => ({
      id, label: id, toolId: id, toolName: id, resourceId: 'cluster', command: 'true',
      inputs: [], outputs: [], params: [], concreteFiles: [], status: 'ready',
    })),
    edges: [{ id: 'e', fromNodeId: 'a', fromPort: 'out', toNodeId: 'b', toPort: 'in' }],
    annotations: [], createdAt: now, updatedAt: now,
  })
  const pending = jobs.submitJob({ sessionId: 'test', kind: 'workflow', workflowId: 'batch' })
  await jobs.pollOnce()
  assert.deepEqual(calls, ['upload'])
  hold.resolve()
  const job = await pending
  assert.equal(job.status, 'queued')
  db.upsertJob({ ...job, status: 'failed', nodes: [{ ...job.nodes[0], status: 'failed' }, job.nodes[1]] })
  await assert.rejects(jobs.controlJob(job.id, 'retry', 'a'), /下游仍依赖原作业号/)
  assert.deepEqual(calls, ['upload', 'submit'])
})

test('custom SSH uploads include the user files and private wrapper in one archive without overwriting scripts', async (t) => {
  let archive: Buffer | undefined
  const { root, jobs } = localFixture(t, {
    async transfer(_: string, opts: { localPath: string; uploadDir: string }) {
      archive = spawnSync('tar', tarUploadArgs(opts)).stdout
    },
    async exec() { return sshResult('{"main":"3"}\n{"main":"4"}') },
  })
  const workDir = join(root, 'user input')
  mkdirSync(workDir)
  const file = join(workDir, 'job.slurm')
  writeFileSync(file, 'user script')
  const job = await jobs.submitJob({ kind: 'custom', sessionId: 'test', command: 'true', resourceId: 'cluster', workDir })
  assert.equal(job.status, 'unknown')
  assert.match(job.errorSummary!, /多份回执/)
  const files = spawnSync('tar', ['-tzf', '-'], { input: archive, encoding: 'utf8' }).stdout
  assert.match(files, /job\.slurm/)
  assert.match(files, /\.aimlab-att-.*\.slurm/)
  assert.equal(readFileSync(file, 'utf8'), 'user script')
})

test('Slurm options apply only to Slurm nodes in a mixed workflow, including retries', async (t) => {
  const scripts: string[] = []
  const ssh = {
    async transfer(id: string, opts: { localPath: string }) {
      scripts.push(readFileSync(join(opts.localPath, 'job.' + id), 'utf8'))
      throw new Error('fixture upload failed')
    },
  }
  const { root, db, jobs } = localFixture(t, ssh)
  const schedulers = ['lsf', 'slurm'] as const
  for (const scheduler of schedulers) {
    db.upsertResource({
      ...db.getResource('cluster')!, id: scheduler, scheduler,
      schedulerDefaults: { qos: 'normal', slurmOptions: { constraint: 'gpu' } },
    })
  }
  const input = { sessionId: 'test', kind: 'single', command: 'echo test', qos: 'high' } as const
  await assert.rejects(jobs.submitJob({ ...input, resourceId: 'lsf' }), /Slurm/)
  await assert.rejects(jobs.submitJob({ ...input, resourceId: 'slurm', slurmOptions: { wait: true } }), /slurmOptions/)
  assert.equal(db.listJobs().length, 0)
  db.upsertWorkflow({
    id: 'mixed', sessionId: 'test', workspaceRoot: root, title: 'Mixed', revision: 1,
    nodes: schedulers.map((id) => ({
      id, label: id, toolId: 'fixture', toolName: 'fixture', resourceId: id, command: 'echo test',
      inputs: [], outputs: [], params: [], concreteFiles: [], status: 'ready',
    })),
    edges: [], annotations: [], createdAt: now, updatedAt: now,
  })
  const job = await jobs.submitJob({ ...input, kind: 'workflow', workflowId: 'mixed' })
  db.upsertWorkflow({ ...db.getWorkflow('mixed')!, sessionId: 'unrelated', nodes: [] })
  await assert.rejects(jobs.submitJob({ ...input, kind: 'workflow', workflowId: 'mixed' }), /没有可执行节点/)
  await jobs.controlJob(job.id, 'retry', 'slurm')
  db.upsertJob({ ...job, flowEdges: undefined })
  await assert.rejects(jobs.controlJob(job.id, 'retry', 'slurm'), /缺少原始工作流/)
  assert.equal(scripts.length, 3)
  assert.match(scripts[0], /#BSUB/)
  assert.doesNotMatch(scripts[0], /qos|constraint/)
  for (const script of scripts.slice(1)) {
    assert.match(script, /#SBATCH --qos=high/)
    assert.match(script, /#SBATCH --constraint=gpu/)
  }
})

test('Slurm and LSF paths with spaces use the submitted working directory', () => {
  const common = { attemptId: 'att-1', workDir: '/scratch/fixture runs/n1' }
  assert.throws(() => buildLsfHeader({ ...common, defaults: { queue: 'x\n#BSUB -o other.log' } }), /LSF/)
  const slurm = buildSlurmHeader({ jobName: 'fixture', ...common })
  assert.match(slurm, /#SBATCH --chdir=\./)
  assert.match(slurm, /#SBATCH --output=\.\/stdout.log/)
  const lsf = buildLsfHeader(common)
  assert.match(lsf, /#BSUB -cwd \./)
  assert.match(lsf, /#BSUB -e \.\/stderr.log/)
  assert.ok(!`${slurm}${lsf}`.includes('~/'))
})

const shell = process.platform === 'win32' ? 'sh.exe' : '/bin/sh'
const shellTest = { skip: spawnSync(shell, ['-c', 'true'], { timeout: 5000 }).status !== 0 && 'POSIX shell unavailable' }
function runShell(command: string, home = tmpdir()) {
  return spawnSync(shell, ['-c', command], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 5000 })
}

test('a failed Slurm call stops its DAG before the second submission', shellTest, () => {
  const home = mkdtempSync(join(tmpdir(), 'aml-slurm-'))
  try {
    mkdirSync(join(home, 'work space'))
    const entries = [
      { nodeId: 'a', workDir: '~/work space', scriptName: 'first.slurm', parentNodeIds: [] },
      { nodeId: 'b', workDir: '~/work space', scriptName: 'second.slurm', parentNodeIds: ['a'] },
    ]
    const run = (mock: string) => {
      const command = `${mock}\n${buildBatchedDagSubmitCommand('slurm', entries)}`
      return runShell(command, home)
    }
    const failure = run(`sbatch() { echo "$*" >&2; return 7; }`)
    assert.equal(failure.status, 7)
    assert.match(failure.stderr, /first\.slurm/)
    assert.doesNotMatch(failure.stderr, /second\.slurm/)
    const zero = run('sbatch() { echo "$*" >&2; echo 0; }')
    assert.notEqual(zero.status, 0)
    assert.doesNotMatch(zero.stderr, /second\.slurm/)
    const success = run(`sbatch() { [ "$PWD" = "$HOME/work space" ] || return 2; case "$*" in *first.slurm) echo '501;cluster';; *--dependency=afterok:501*second.slurm) echo 502;; *) return 3;; esac; }`)
    assert.equal(success.status, 0, success.stderr)
    assert.deepEqual(JSON.parse(success.stdout.trim()), { a: '501', b: '502' })
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('polling ignores an exit receipt left by an earlier attempt of the same node', () => {
  const node = { nodeId: 'n1', schedulerJobId: '99', status: 'queued', attemptId: 'att-new' } as JobNodeState
  const result = parseBatchedPollOutput('slurm', '===SQUEUE===\n99|PENDING\n===EXITS===\nn1|{"attemptId":"att-old","exitCode":1}', [node])
  assert.equal(result.get('n1')?.status, 'queued')
  for (const row of ['903|RUNNING|aimlab:att-new-other', 'bad|FAILED|aimlab:att-new', '0|COMPLETED|aimlab:att-new',
    '904|COMPLETED|aimlab:att-new\n905|RUNNING|aimlab:att-new']) {
    assert.deepEqual(parseReconcileOutput('slurm', row, 'att-new'), {})
  }
})

test('Slurm polling only queries accounting for IDs absent from the live queue', shellTest, () => {
  const mock = 'squeue() { echo "501|RUNNING"; }; sacct() { printf "ACCT_ARGS:%s\\n" "$*"; echo "502|COMPLETED|0:0"; }'
  const command = mock + '\n' + buildBatchedPollCommand('slurm', [
    { nodeId: 'a', schedulerJobId: '501', workDir: '/aimlab-test-unavailable/a' },
    { nodeId: 'b', schedulerJobId: '502', workDir: '/aimlab-test-unavailable/b' },
  ])
  const result = runShell(command)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ACCT_ARGS:[^\r\n]*-j 502 /)
  assert.doesNotMatch(result.stdout, /ACCT_ARGS:[^\r\n]*501/)
  assert.match(result.stdout, /502\|COMPLETED/)
})

test('stop script confirms observations instead of treating failure or absent unknown dispatch as cancelled', shellTest, () => {
  const verify = (mock: string, unconfirmedAttemptIds: readonly string[]) => {
    const command = mock + '\n' + buildStopJobCommand('slurm', {
      schedulerJobIds: ['501'], attemptIds: ['att-fixture'], unconfirmedAttemptIds,
    })
    return runShell(command)
  }
  const running = verify('squeue() { echo "501|aimlab:att-fixture"; }; scancel() { return 1; }', [])
  assert.notEqual(running.status, 0)
  assert.doesNotMatch(running.stdout, /AIMLAB_STOP_OK/)
  const unknown = verify('squeue() { return 0; }; scancel() { return 1; }', ['att-fixture'])
  assert.notEqual(unknown.status, 0)
  assert.doesNotMatch(unknown.stdout, /AIMLAB_STOP_OK/)
  const invalid = verify('squeue() { return 0; }; scancel() { return 1; }', ['att-invalid tag'])
  assert.notEqual(invalid.status, 0)
  const sibling = verify('squeue() { echo "502|aimlab:att-fixture-other"; }; scancel() { return 1; }', ['att-fixture'])
  assert.doesNotMatch(sibling.stdout, /AIMLAB_STOP_OBSERVED/)
  const alreadyAbsent = verify('squeue() { return 0; }; scancel() { return 1; }', [])
  assert.equal(alreadyAbsent.status, 0, alreadyAbsent.stderr)
  assert.match(alreadyAbsent.stdout, /AIMLAB_STOP_OK/)
})

function localFixture(t: { after: (cleanup: () => void) => void }, transport: object, emit: (ev: AimlabEvent) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'aml-job-lifecycle-'))
  const db = new StateDatabase(root)
  const jobs = new JobService(db, transport as SshManager, emit)
  t.after(() => { jobs.stop(); db.close(); rmSync(root, { recursive: true, force: true }) })
  for (const id of ['cluster', 'other', 'offline']) {
    db.upsertResource({
      id, name: id, kind: 'ssh', scheduler: 'slurm',
      ssh: { host: 'fixture.invalid', port: 22, username: 'fixture', authMode: 'key', remoteWorkspaceRoot: '~/fixture' },
      toolEnvs: {}, createdAt: now, updatedAt: now,
    })
  }
  return { root, db, jobs }
}

function fixtureNode(root: string, nodeId: string, resourceId: string, status: JobNodeState['status'], id?: string): JobNodeState {
  return {
    nodeId, label: nodeId, toolId: 'fixture', resourceId, status, scheduler: resourceId === 'local' ? 'direct' : 'slurm',
    attemptId: `attempt-${nodeId}`, schedulerJobId: id, localDir: root,
    remoteDir: resourceId === 'local' ? undefined : `~/fixture/${nodeId}`,
    paramsSnapshot: [], concreteFiles: [], outputs: [],
  }
}

function fixtureJob(root: string, id: string, status: JobRecord['status'], nodes: readonly JobNodeState[]): JobRecord {
  return {
    id, attemptId: `attempt-${id}`, sessionId: 'fixture', resourceId: nodes[0].resourceId, scheduler: nodes[0].scheduler,
    kind: 'workflow', title: id, status, localDir: root, needsAttention: false, errorHandled: false,
    lastViewedAt: null, lastObservedAt: null, nodes, submittedAt: now, updatedAt: now,
  }
}

function sshResult(stdout: string, exitCode = 0) {
  return { exitCode, stdout, stderr: '', output: stdout }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { resolve, promise }
}

for (const action of ['cancel', 'delete'] as const) {
  test(`${action} during upload prevents dispatch without leaving phantom stops`, async (t) => {
    const staging = deferred<void>()
    const upload = deferred<void>()
    let schedulerCalls = 0
    const { db, jobs } = localFixture(t, {
      async transfer() { staging.resolve(); await upload.promise },
      async exec() { schedulerCalls += 1; return sshResult('{"main":"1042"}') },
    })
    const submitted = jobs.submitJob({ kind: 'custom', sessionId: 'fixture', resourceId: 'cluster', command: 'echo synthetic' })
    await staging.promise
    const id = db.listJobs()[0].id
    if (action === 'cancel') await jobs.controlJob(id, 'cancel')
    else jobs.deleteJob(id)
    upload.resolve()
    await submitted
    assert.equal(db.getJob(id)?.status, action === 'cancel' ? 'cancelled' : undefined)
    assert.equal(schedulerCalls, 0)
    assert.equal(db.listPendingJobStops().length, 0)
  })

  test(`${action} during dispatch persists one stop and incorporates late receipts`, async (t) => {
    const dispatch = deferred<void>()
    const receipt = deferred<ReturnType<typeof sshResult>>()
    let connected = false
    let stopConfirmed = false
    const stopCalls: string[] = []
    const { db, jobs } = localFixture(t, {
      async transfer() {},
      async checkAlive(_id: string, options: { autoConnect?: boolean }) {
        assert.equal(options.autoConnect, false)
        return { state: connected ? 'connected' : 'disconnected' }
      },
      async exec(_id: string, command: string, options: { autoConnect?: boolean }) {
        if (!command.includes('AIMLAB_STOP_OK')) { dispatch.resolve(); return receipt.promise }
        assert.equal(options.autoConnect, false)
        stopCalls.push(command)
        return stopConfirmed ? sshResult('AIMLAB_STOP_OK\n') : sshResult('AIMLAB_STOP_PENDING\n', 1)
      },
    })
    const submitted = jobs.submitJob({ kind: 'custom', sessionId: 'fixture', resourceId: 'cluster', command: 'echo synthetic' })
    await dispatch.promise
    const id = db.listJobs()[0].id
    if (action === 'cancel') assert.ok((await jobs.controlJob(id, 'cancel')).cancelRequestedAt)
    else jobs.deleteJob(id)
    assert.equal(db.listPendingJobStops().length, 1)
    assert.equal(stopCalls.length, 0)
    receipt.resolve(sshResult('{"main":"1042"}'))
    await submitted
    await new Promise(setImmediate)
    assert.equal(db.getJob(id)?.status, action === 'cancel' ? 'unknown' : undefined)
    assert.equal(db.listPendingJobStops().length, 1)
    assert.deepEqual(db.listPendingJobStops()[0].schedulerJobIds, ['1042'])
    assert.deepEqual(db.listPendingJobStops()[0].unconfirmedAttemptIds, [])
    if (action === 'cancel') await assert.rejects(jobs.controlJob(id, 'retry'), /不能重试/)
    connected = true
    await jobs.onResourceReconnected('cluster')
    assert.equal(db.getJob(id)?.status, action === 'cancel' ? 'unknown' : undefined)
    assert.match(stopCalls[0], /scancel 1042/)
    stopConfirmed = true
    await jobs.onResourceReconnected('cluster')
    assert.equal(db.getJob(id)?.status, action === 'cancel' ? 'cancelled' : undefined)
    assert.equal(db.getJob(id)?.cancelRequestedAt, undefined)
    assert.equal(db.listPendingJobStops().length, 0)
  })
}

test('late reconciliation cannot revive cancelled jobs, erase sibling receipts or enable retry after cancellation', async (t) => {
  const receipt = deferred<ReturnType<typeof sshResult>>()
  const { root, db, jobs } = localFixture(t, {
    async checkAlive() { return { state: 'connected' } },
    async exec(_: string, cmd: string) {
      if (cmd.includes('AIMLAB_STOP_OK')) return sshResult('AIMLAB_STOP_OK')
      if (cmd.includes('===EXITS===')) return sshResult('===SQUEUE===\n4|COMPLETED\n===EXITS===\n')
      return receipt.promise
    },
  })
  for (const id of ['cancelled', 'ongoing']) {
    db.upsertJob(fixtureJob(root, id, 'unknown', [
      fixtureNode(root, 'missing', 'cluster', 'unknown'),
      fixtureNode(root, 'live', 'cluster', 'running', '4'),
      { ...fixtureNode(root, 'bad', 'cluster', 'failed'), command: 'true' },
    ]))
  }
  const pending = ['cancelled', 'ongoing'].map((id) => jobs.controlJob(id, 'reconcile'))
  await jobs.pollOnce()
  await jobs.controlJob('cancelled', 'cancel')
  receipt.resolve(sshResult('5|RUNNING|aimlab:attempt-missing'))
  const [cancelled, ongoing] = await Promise.all(pending)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(ongoing.nodes[1].status, 'completed')
  assert.equal(ongoing.nodes[0].status, 'running')
  await assert.rejects(jobs.controlJob('cancelled', 'retry', 'bad'), /取消/)
})

test('a failed branch only blocks descendants across four-node DAGs, including queued afterok children', () => {
  const states = ['failed', 'completed', 'cancelled', 'pending', 'queued', 'submitting', 'running', 'unknown'] as const
  // In topological order the six possible edges give all 64 DAGs on these four positions.
  const edges = [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]]
  for (let mask = 0; mask < 64; mask++) {
    const dag = edges.filter((_, i) => mask & (1 << i))
    const base = [0, 1, 2, 3].map((i) => ({
      ...fixtureNode('.', String(i), 'cluster', 'pending'),
      parentNodeIds: dag.filter(([, to]) => to === i).map(([from]) => String(from)),
    }))
    for (let code = 0; code < states.length ** 4; code++) {
      const nodes = base.map((node, i) => ({ ...node, status: states[(code >> (3 * i)) & 7] }))
      if (!nodes.some((n) => n.status === 'failed')) continue
      const blocked = new Set(dag.filter(([from]) => nodes[from].status !== 'completed').map(([, to]) => to))
      const live = nodes.some(({ status }, i) => ['running', 'submitting'].includes(status) ||
        (['pending', 'queued'].includes(status) && !blocked.has(i)))
      const expected = live ? 'partial_failed' : nodes.some((n) => n.status === 'unknown') ? 'unknown' : 'failed'
      assert.equal(aggregateWorkflowJobStatus(nodes).status, expected, `graph ${mask}, states ${code}`)
      assert.equal(aggregateWorkflowJobStatus(nodes.reverse()).status, expected)
    }
  }
})

test('temperature sweep keeps four siblings active, survives restart and fails when work runs out', async (t) => {
  let finished = false
  const ids = ['1380', '1390', '1412', '1425', '1438']
  const transport = { async exec() {
    const rows = ids.map((id) => id + (id === '1390' ? '|FAILED|1:0' : finished ? '|COMPLETED|0:0' : '|RUNNING|0:0'))
    return sshResult('===SACCT===\n' + rows.join('\n') + '\n===EXITS===\n')
  } }
  const { root, jobs, db } = localFixture(t, transport)
  const job = fixtureJob(root, 'scan', 'running', ids.map((id) => fixtureNode(root, 't' + id, 'cluster', 'running', id)))
  db.upsertJob(job)
  await jobs.pollOnce()
  const partial = db.getJob(job.id)!
  assert.equal(partial.status, 'partial_failed')
  assert.equal(partial.nodes.filter((node) => node.status === 'running').length, 4)
  assert.match(partial.errorSummary!, /t1390/)
  assert.ok(isActiveJobStatus(partial.status) && isJobInProgress(partial))
  assert.equal(jobSortTier(partial), 1)
  jobs.stop()
  db.upsertJob({ ...partial, status: 'failed' })
  const reopened = new JobService(db, transport as unknown as SshManager, () => {})
  try {
    assert.equal(db.getJob(job.id)?.status, 'partial_failed')
    await reopened.controlJob(job.id, 'ack_error')
    await reopened.pollOnce()
    assert.equal(db.getJob(job.id)?.needsAttention, false)
    finished = true
    await reopened.pollOnce()
    const final = db.getJob(job.id)!
    assert.equal(final.status, 'failed')
    assert.equal(final.needsAttention, true)
    assert.equal(final.errorHandled, false)
    assert.equal(isJobInProgress(final), false)
    assert.equal(jobSortTier(final), 0)
  } finally {
    reopened.stop()
  }
})

test('a Windows BOM receipt is accepted and a failed sibling does not stop monitoring', async (t) => {
  const pollResources: string[] = []
  const { root, db, jobs } = localFixture(t, {
    async exec(resourceId: string, _command: string, options: { autoConnect?: boolean }) {
      assert.equal(options.autoConnect, false)
      pollResources.push(resourceId)
      return sshResult('===SACCT===\n123|COMPLETED|0:0\n===EXITS===\n')
    },
  })
  const local = fixtureNode(root, 'local-exit', 'local', 'running')
  writeFileSync(join(root, '.aimlab-exit.json'), '\uFEFF' + JSON.stringify({ attemptId: local.attemptId, exitCode: 0 }))
  db.upsertJob(fixtureJob(root, 'local-job', 'running', [local]))
  db.upsertJob(fixtureJob(root, 'mixed-job', 'failed', [
    fixtureNode(root, 'failed', 'cluster', 'failed'),
    fixtureNode(root, 'remote-running', 'cluster', 'running', '123'),
  ]))
  await jobs.pollOnce()
  assert.deepEqual(pollResources, ['cluster'])
  assert.equal(db.getJob('local-job')?.status, 'completed')
  assert.equal(db.getJob('mixed-job')?.status, 'failed')
  assert.equal(db.getJob('mixed-job')?.nodes[1].status, 'completed')
})

test('stopping is atomic with record deletion, cancellation and confirmation', async (t) => {
  const { root, db, jobs } = localFixture(t, {
    async checkAlive() { return { state: 'connected' } },
    async exec() { return sshResult('AIMLAB_STOP_OK') },
  })
  const job = fixtureJob(root, 'atomic', 'running', [fixtureNode(root, 'run', 'cluster', 'running', '123')])
  db.upsertJob(job)
  db.db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT, 'delete failure'); END;
    CREATE TRIGGER fail_save BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT, 'save failure'); END;`)
  assert.throws(() => jobs.deleteJob(job.id), /delete failure/)
  await assert.rejects(jobs.controlJob(job.id, 'cancel'), /save failure/)
  assert.equal(db.getJob(job.id)?.status, 'running')
  assert.equal(db.listPendingJobStops().length, 0)
  db.db.exec(`DROP TRIGGER fail_save;
    CREATE TRIGGER fail_finish BEFORE UPDATE ON jobs WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'finish failure'); END;`)
  await assert.rejects(jobs.controlJob(job.id, 'cancel'), /finish failure/)
  assert.equal(db.listPendingJobStops().length, 1)
  db.db.exec('DROP TRIGGER fail_finish')
  await jobs.processPendingStops()
  assert.equal(db.listPendingJobStops().length, 0)
  assert.equal(db.getJob(job.id)?.status, 'cancelled')
})

test('restart resumes only an unsent child whose inputs were already confirmed', async (t) => {
  let submitted = 0
  let online = false
  const transport = {
    getStatus: (id: string) => ({ state: id === 'cluster' && online ? 'connected' : 'disconnected' }),
    async transfer() {},
    async exec(_: string, cmd: string) {
      if (cmd.includes('===EXITS===')) return sshResult('===SQUEUE===\n54|RUNNING\n===EXITS===\n')
      submitted++
      return sshResult('{"ready":"54"}')
    },
  }
  const { root, db, jobs } = localFixture(t, transport)
  const job = fixtureJob(root, 'resume', 'pending', [
    fixtureNode(root, 'done', 'other', 'completed'),
    { ...fixtureNode(root, 'ready', 'cluster', 'pending'), parentNodeIds: ['done'], command: 'true' },
    fixtureNode(root, 'waiting', 'offline', 'queued', '81'),
  ])
  db.upsertJob({ ...job, workflowId: 'resume', flowEdges: [] })
  jobs.stop()
  const restored = new JobService(db, transport as unknown as SshManager, () => {})
  t.after(() => restored.stop())
  await restored.pollOnce()
  assert.equal(submitted, 0)
  assert.equal(restored.getJob(job.id)?.nodes[1].status, 'pending')
  online = true
  await restored.onResourceReconnected('cluster')
  await restored.pollOnce()
  assert.equal(submitted, 1)
  assert.equal(restored.getJob(job.id)?.nodes[1].status, 'running')
})

test('persisted in-flight submissions reopen as unknown and cannot dispatch again', async (t) => {
  let schedulerCalls = 0
  const ssh = { async exec() { schedulerCalls += 1; return sshResult('{"main":"1042"}') } }
  const { root, db, jobs } = localFixture(t, ssh)
  db.upsertJob(fixtureJob(root, 'interrupted-workflow', 'submitting', [fixtureNode(root, 'main', 'cluster', 'pending')]))
  jobs.stop()
  const reopened = new JobService(db, ssh as unknown as SshManager, () => {})
  t.after(() => reopened.stop())
  assert.equal(reopened.getJob('interrupted-workflow')?.status, 'unknown')
  await assert.rejects(reopened.controlJob('interrupted-workflow', 'retry'), /不能重试/)
  assert.equal(schedulerCalls, 0)
})

test('simultaneous reconnects during another poll refresh each affected resource once', async (t) => {
  const requests: string[] = []
  const { root, db, jobs } = localFixture(t, {
    async exec(id: string) { requests.push(id); return sshResult('===SQUEUE===\n8|RUNNING\n===EXITS===') },
  })
  for (const id of ['cluster', 'other']) {
    db.upsertJob(fixtureJob(root, id, 'queued', [fixtureNode(root, id, id, 'queued', '8')]))
  }
  await Promise.all(['cluster', 'other', 'other'].map((id) => jobs.onResourceReconnected(id)))
  assert.deepEqual(requests, ['cluster', 'other'])
  assert.equal(db.getJob('other')?.status, 'running')
})

test('automatic monitor batches by resource, avoids overlapping polls and backs off disconnected resources', async (t) => {
  let timeMs = 1_000_000
  t.mock.method(Date, 'now', () => timeMs)
  t.mock.method(Math, 'random', () => 0)
  const requests: string[] = []
  const enteredFirstPoll = deferred<void>()
  const firstPoll = deferred<void>()
  const { root, db, jobs } = localFixture(t, {
    async exec(resourceId: string, cmd: string, options: { autoConnect?: boolean }) {
      assert.equal(options.autoConnect, false)
      requests.push(resourceId)
      if (requests.length === 1) { enteredFirstPoll.resolve(); await firstPoll.promise }
      if (resourceId === 'offline') throw new Error('fixture SSH not connected')
      if (resourceId === 'cluster') assert.match(cmd, /squeue -h -j (?:8,9|9,8)/)
      return sshResult('===EXITS===\n')
    },
  })
  const seed = (id: string, resource: string, status: JobNodeState['status'], schedulerId: string) =>
    db.upsertJob(fixtureJob(root, id, status, [fixtureNode(root, id, resource, status, schedulerId)]))
  seed('same-1', 'cluster', 'running', '8')
  seed('same-2', 'cluster', 'running', '9')
  seed('queued', 'other', 'queued', '10')
  seed('disconnected', 'offline', 'running', '11')
  seed('pending', 'other', 'pending', '12')

  const polling = jobs.pollOnce({ background: true })
  await enteredFirstPoll.promise
  await jobs.pollOnce({ background: true })
  assert.equal(requests.length, 1)
  firstPoll.resolve()
  await polling
  assert.equal(requests.length, 3)
  timeMs += 15_000
  await jobs.pollOnce({ background: true })
  assert.deepEqual(requests.slice(3), ['cluster'])
  timeMs += 15_000
  await jobs.pollOnce({ background: true })
  assert.equal(requests.length, 7)
  assert.equal(requests.filter((id) => id === 'offline').length, 2)
  timeMs += 30_000
  await jobs.pollOnce({ background: true })
  assert.equal(requests.filter((id) => id === 'offline').length, 2)
})

test('automatic polls and failure backoff preserve a configured 600-second floor', async (t) => {
  let timeMs = 1_000_000
  t.mock.method(Date, 'now', () => timeMs)
  t.mock.method(Math, 'random', () => 0)
  const requests: string[] = []
  const { root, db, jobs } = localFixture(t, {
    async exec(resourceId: string) {
      requests.push(resourceId)
      if (resourceId === 'offline') throw new Error('fixture SSH not connected')
      return sshResult('===EXITS===\n')
    },
  })
  db.saveSettings({ pollIntervalSec: 600 })
  for (const [resourceId, schedulerId] of [['cluster', '12'], ['offline', '13']]) {
    db.upsertJob(fixtureJob(root, resourceId, 'running', [fixtureNode(root, resourceId, resourceId, 'running', schedulerId)]))
  }
  await jobs.pollOnce({ background: true })
  assert.equal(requests.length, 2)
  timeMs += 599_000
  await jobs.pollOnce({ background: true })
  assert.equal(requests.length, 2)
  timeMs += 1_000
  await jobs.pollOnce({ background: true })
  assert.equal(requests.length, 4)
})
