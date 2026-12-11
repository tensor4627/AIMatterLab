import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildBatchedDagSubmitCommand, buildLsfHeader, buildSlurmHeader, parseBatchedPollOutput } from '../src/jobs/scripts.ts'
import { JobService } from '../src/jobs/service.ts'
import type { AimlabEvent, JobNodeState, WorkflowRecord } from '../src/shared/types.ts'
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
})
