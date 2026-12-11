import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildBatchedDagSubmitCommand, buildBatchedPollCommand, buildLsfHeader, buildSlurmHeader, buildStopJobCommand, parseBatchedPollOutput, parseReconcileOutput } from '../src/jobs/scripts.ts'
import { JobService } from '../src/jobs/service.ts'
import type { AimlabEvent, JobNodeState, JobRecord, WorkflowRecord } from '../src/shared/types.ts'
import { toWslPath, type SshManager } from '../src/ssh/transport.ts'
import { StateDatabase } from '../src/storage/db.ts'

const now = '2026-12-11T00:00:00Z'

test('SSH staging failure is definite, but loss after calling submit stays unknown and cannot be retried', async (t) => {
  for (const kind of ['custom', 'workflow'] as const) {
    await t.test(kind, async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'aml-submit-'))
      const db = new StateDatabase(root)
      let stageFails = true
      const schedulerCommands: string[] = []
      const events: AimlabEvent[] = []
      const ssh = {
        async transfer(_resourceId: string, opts: { localPath: string; remotePath: string }) {
          const dir = kind === 'workflow' ? join(opts.localPath, 'n1') : opts.localPath
          assert.match(readFileSync(join(dir, 'job.slurm'), 'utf8'), /echo sample/)
          assert.match(opts.remotePath, /^~\/fixture\/aimatterlab-runs\/job-/)
          if (stageFails) throw new Error('fixture transfer truncated')
          return { ok: true, method: 'fixture' }
        },
        async exec(_resourceId: string, command: string) {
          schedulerCommands.push(command)
          throw new Error('fixture connection closed after submission began')
        },
      }
      const jobs = new JobService(db, ssh as unknown as SshManager, (e) => events.push(e))
      t.after(() => { jobs.stop(); db.close(); rmSync(root, { recursive: true, force: true }) })
      db.upsertResource({
        id: 'cluster', name: 'Fixture', kind: 'ssh', scheduler: 'slurm',
        ssh: { host: 'fixture.invalid', port: 22, username: 'fixture', authMode: 'interactive_2fa', remoteWorkspaceRoot: '~/fixture' },
        toolEnvs: {}, createdAt: now, updatedAt: now,
      })
      const workflow: WorkflowRecord = {
        id: 'wf-fixture', sessionId: 'test', workspaceRoot: root, title: 'Fixture DAG', revision: 1,
        nodes: ['n1', 'n2'].map((id) => ({
          id, label: id, toolId: 'fixture', toolName: 'fixture', resourceId: 'cluster', command: 'echo sample',
          inputs: [], outputs: [], params: [], concreteFiles: [], status: 'ready',
        })),
        edges: [{ id: 'e', fromNodeId: 'n1', fromPort: 'out', toNodeId: 'n2', toPort: 'in' }],
        annotations: [], createdAt: now, updatedAt: now,
      }
      db.upsertWorkflow(workflow)
      const input = { sessionId: 'test', kind, command: 'echo sample', resourceId: 'cluster', workflowId: workflow.id }
      const failed = await jobs.submitJob(input)
      assert.equal(schedulerCommands.length, 0)
      assert.equal(db.getJob(failed.id)?.status, 'failed')
      assert.ok(failed.nodes.every((n) => n.status === 'failed' && !n.schedulerJobId))
      assert.match(failed.errorSummary ?? '', /未调用调度提交.*fixture transfer truncated/)
      assert.ok(events.some((e) => e.type === 'job.alert' && e.jobId === failed.id && e.status === 'failed'))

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

test('Slurm and LSF home-relative job headers use the submitted working directory', () => {
  const common = { attemptId: 'att-1', workDir: '~/fixture runs/n1' }
  const slurm = buildSlurmHeader({ jobName: 'fixture', ...common })
  assert.match(slurm, /#SBATCH --chdir=\./)
  assert.match(slurm, /#SBATCH --output=\.\/stdout.log/)
  const lsf = buildLsfHeader(common)
  assert.match(lsf, /#BSUB -cwd \./)
  assert.match(lsf, /#BSUB -e \.\/stderr.log/)
  assert.ok(!`${slurm}${lsf}`.includes('~/'))
})

test('a failed Slurm call stops its DAG before the second submission', (t) => {
  const wsl = process.platform === 'win32'
  if (wsl && spawnSync('wsl.exe', ['--', 'true'], { timeout: 5000 }).status !== 0) {
    t.skip('a POSIX shell is required for the stub scheduler')
    return
  }
  const home = mkdtempSync(join(tmpdir(), 'aml-slurm-'))
  try {
    mkdirSync(join(home, 'work space'))
    const entries = [
      { nodeId: 'a', workDir: '~/work space', scriptName: 'first.slurm', parentNodeIds: [] },
      { nodeId: 'b', workDir: '~/work space', scriptName: 'second.slurm', parentNodeIds: ['a'] },
    ]
    const run = (mock: string) => {
      const command = `${mock}\n${buildBatchedDagSubmitCommand('slurm', entries)}`
      const args = ['/bin/sh', '-c', command]
      return wsl
        ? spawnSync('wsl.exe', ['--exec', '/usr/bin/env', `HOME=${toWslPath(home)}`, ...args], { encoding: 'utf8', timeout: 5000 })
        : spawnSync(args[0], args.slice(1), { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 5000 })
    }
    const failure = run(`sbatch() { echo "$*" >&2; return 7; }`)
    assert.equal(failure.status, 7)
    assert.match(failure.stderr, /first\.slurm/)
    assert.doesNotMatch(failure.stderr, /second\.slurm/)
    const success = run(`sbatch() { [ "$PWD" = "$HOME/work space" ] || return 2; case "$*" in *first.slurm) echo '501;cluster';; *--dependency=afterok:501*second.slurm) echo 502;; *) return 3;; esac; }`)
    assert.equal(success.status, 0, success.stderr)
    assert.deepEqual(JSON.parse(success.stdout.trim()), { a: '501', b: '502' })
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('polling ignores an exit receipt left by an earlier attempt of the same node', () => {
  const node = { nodeId: 'n1', schedulerJobId: '99', status: 'queued', attemptId: 'att-new' } as JobNodeState
  const result = parseBatchedPollOutput('slurm', '===SQUEUE===\n99|PENDING\n===EXITS===\nn1|{"attemptId":"att-old","exitCode":1}', [node])
  assert.equal(result.get('n1')?.status, 'queued')
  assert.deepEqual(parseReconcileOutput('slurm', '903|RUNNING|aimlab:att-new-other', 'att-new'), {})
})

test('Slurm polling only queries accounting for IDs absent from the live queue', (t) => {
  const wsl = process.platform === 'win32'
  if (wsl && spawnSync('wsl.exe', ['--', 'true'], { timeout: 5000 }).status !== 0) {
    t.skip('a POSIX shell is required for the stub scheduler')
    return
  }
  const mock = 'squeue() { echo "501|RUNNING"; }; sacct() { printf "ACCT_ARGS:%s\\n" "$*"; echo "502|COMPLETED|0:0"; }'
  const command = mock + '\n' + buildBatchedPollCommand('slurm', [
    { nodeId: 'a', schedulerJobId: '501', workDir: '/aimlab-test-unavailable/a' },
    { nodeId: 'b', schedulerJobId: '502', workDir: '/aimlab-test-unavailable/b' },
  ])
  const args = ['/bin/sh', '-c', command]
  const result = wsl
    ? spawnSync('wsl.exe', ['--exec', ...args], { encoding: 'utf8', timeout: 5000 })
    : spawnSync(args[0], args.slice(1), { encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ACCT_ARGS:[^\r\n]*-j 502 /)
  assert.doesNotMatch(result.stdout, /ACCT_ARGS:[^\r\n]*501/)
  assert.match(result.stdout, /502\|COMPLETED/)
})

test('stop script confirms observations instead of treating failure or absent unknown dispatch as cancelled', (t) => {
  const wsl = process.platform === 'win32'
  if (wsl && spawnSync('wsl.exe', ['--', 'true'], { timeout: 5000 }).status !== 0) {
    t.skip('a POSIX shell is required for the stub scheduler')
    return
  }
  const verify = (mock: string, unconfirmedAttemptIds: readonly string[]) => {
    const command = mock + '\n' + buildStopJobCommand('slurm', {
      schedulerJobIds: ['501'], attemptIds: ['att-fixture'], unconfirmedAttemptIds,
    })
    const args = ['/bin/sh', '-c', command]
    return wsl
      ? spawnSync('wsl.exe', ['--exec', ...args], { encoding: 'utf8', timeout: 5000 })
      : spawnSync(args[0], args.slice(1), { encoding: 'utf8', timeout: 5000 })
  }
  const running = verify('squeue() { echo "501|aimlab:att-fixture"; }; scancel() { return 1; }', [])
  assert.notEqual(running.status, 0)
  assert.doesNotMatch(running.stdout, /AIMLAB_STOP_OK/)
  const unknown = verify('squeue() { return 0; }; scancel() { return 1; }', ['att-fixture'])
  assert.notEqual(unknown.status, 0)
  assert.doesNotMatch(unknown.stdout, /AIMLAB_STOP_OK/)
  const alreadyAbsent = verify('squeue() { return 0; }; scancel() { return 1; }', [])
  assert.equal(alreadyAbsent.status, 0, alreadyAbsent.stderr)
  assert.match(alreadyAbsent.stdout, /AIMLAB_STOP_OK/)
})

function localFixture(t: { after: (cleanup: () => void) => void }, transport: object) {
  const root = mkdtempSync(join(tmpdir(), 'aml-job-lifecycle-'))
  const db = new StateDatabase(root)
  const jobs = new JobService(db, transport as SshManager, () => {})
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

test('cancelling a staged upload prevents any scheduler dispatch', async (t) => {
  const staging = deferred<void>()
  const upload = deferred<void>()
  let schedulerCalls = 0
  const { db, jobs } = localFixture(t, {
    async transfer() { staging.resolve(); await upload.promise },
    async exec() { schedulerCalls += 1; return sshResult('{"main":"1042"}') },
  })
  const submitted = jobs.submitJob({ kind: 'custom', sessionId: 'fixture', resourceId: 'cluster', command: 'echo synthetic' })
  await staging.promise
  const result = await jobs.controlJob(db.listJobs()[0].id, 'cancel')
  upload.resolve()
  assert.equal(result.status, 'cancelled')
  assert.equal((await submitted).status, 'cancelled')
  assert.equal(schedulerCalls, 0)
  assert.equal(db.listPendingJobStops().length, 0)
})

test('cancellation waits for a late scheduler receipt and persists until a stop is observed', async (t) => {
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
  const pending = await jobs.controlJob(id, 'cancel')
  assert.equal(pending.status, 'unknown')
  assert.ok(pending.cancelRequestedAt)
  assert.equal(db.listPendingJobStops().length, 1)
  assert.equal(stopCalls.length, 0)
  receipt.resolve(sshResult('{"main":"1042"}'))
  await submitted
  await new Promise(setImmediate)
  assert.equal(db.getJob(id)?.status, 'unknown')
  assert.deepEqual(db.listPendingJobStops()[0].schedulerJobIds, ['1042'])
  assert.deepEqual(db.listPendingJobStops()[0].unconfirmedAttemptIds, [])
  await assert.rejects(jobs.controlJob(id, 'retry'), /不能重试/)
  connected = true
  await jobs.onResourceReconnected('cluster')
  assert.equal(db.getJob(id)?.status, 'unknown')
  assert.match(stopCalls[0], /scancel 1042/)
  stopConfirmed = true
  await jobs.onResourceReconnected('cluster')
  assert.equal(db.getJob(id)?.status, 'cancelled')
  assert.equal(db.getJob(id)?.cancelRequestedAt, undefined)
  assert.equal(db.listPendingJobStops().length, 0)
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
