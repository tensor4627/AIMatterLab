import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { JobRecord } from '../src/shared/types.ts'
import { StateDatabase, sortJobsForPanel } from '../src/storage/db.ts'

function makeJob(partial: Partial<JobRecord> & Pick<JobRecord, 'id' | 'status' | 'submittedAt'>): JobRecord {
  return {
    attemptId: `att-${partial.id}`,
    sessionId: 'sess-1',
    kind: 'single',
    title: partial.title ?? partial.id,
    resourceId: 'local',
    scheduler: 'direct',
    localDir: '/tmp/run',
    needsAttention: false,
    errorHandled: false,
    lastViewedAt: null,
    lastObservedAt: partial.submittedAt,
    nodes: [],
    updatedAt: partial.submittedAt,
    ...partial,
  }
}

test('StateDatabase seeds local resource and supports CRUD', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-db-'))
  try {
    const db = new StateDatabase(dir)
    const resources = db.listResources()
    assert.equal(resources.length, 1)
    assert.equal(resources[0].id, 'local')

    db.upsertResource({
      id: 'cluster-1',
      name: 'NJU Slurm',
      kind: 'ssh',
      scheduler: 'slurm',
      ssh: {
        host: 'hpc.example.edu',
        port: 22,
        username: 'scientist',
        authMode: 'interactive_2fa',
        remoteWorkspaceRoot: '/scratch/scientist/aml',
      },
      toolEnvs: {},
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
    })
    assert.equal(db.listResources().length, 2)
    assert.equal(db.getResource('cluster-1')?.scheduler, 'slurm')
    assert.equal(db.deleteResource('local'), false)
    assert.equal(db.deleteResource('cluster-1'), true)

    const s = db.saveSettings({ pollIntervalSec: 25 })
    assert.equal(s.pollIntervalSec, 25)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sortJobsForPanel enforces 3-tier priority and newest-first within tier', () => {
  const jobs: JobRecord[] = [
    makeJob({ id: 'read-done-old', status: 'completed', needsAttention: false, submittedAt: '2026-12-11T01:00:00Z' }),
    makeJob({ id: 'running-old', status: 'running', submittedAt: '2026-12-11T02:00:00Z' }),
    makeJob({ id: 'unread-done-old', status: 'completed', needsAttention: true, submittedAt: '2026-12-11T03:00:00Z' }),
    makeJob({ id: 'running-new', status: 'queued', submittedAt: '2026-12-11T05:00:00Z' }),
    makeJob({ id: 'unread-fail', status: 'failed', needsAttention: true, submittedAt: '2026-12-11T04:00:00Z' }),
    makeJob({ id: 'handled-fail', status: 'failed', needsAttention: false, errorHandled: true, submittedAt: '2026-12-11T06:00:00Z' }),
    makeJob({ id: 'unread-done-new', status: 'completed', needsAttention: true, submittedAt: '2026-12-11T07:00:00Z' }),
  ]

  const ordered = sortJobsForPanel(jobs).map((j) => j.id)
  assert.deepEqual(ordered, [
    'unread-fail',      // Tier 0 (unseen exception first)
    'unread-done-new',  // Tier 0 (unseen completed, newest)
    'unread-done-old',  // Tier 0 (unseen completed, older)
    'running-new',      // Tier 1 (queued/running, newest)
    'running-old',      // Tier 1 (running, older)
    'handled-fail',     // Tier 2 (handled exception, newest)
    'read-done-old',    // Tier 2 (viewed completed, older)
  ])
})

test('markViewed moves completed job to Tier 2 while failed job stays in Tier 0 until ack_error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-job-view-'))
  try {
    const db = new StateDatabase(dir)
    const { JobService } = await import('../src/jobs/service.ts')
    const { SshManager } = await import('../src/ssh/transport.ts')
    const ssh = new SshManager(db, () => {})
    const jobs = new JobService(db, ssh, () => {})

    db.upsertJob(makeJob({ id: 'j-done', status: 'completed', needsAttention: true, submittedAt: '2026-12-11T08:00:00Z' }))
    db.upsertJob(makeJob({ id: 'j-fail', status: 'failed', needsAttention: true, errorHandled: false, submittedAt: '2026-12-11T07:00:00Z' }))
    db.upsertJob(makeJob({ id: 'j-run', status: 'running', submittedAt: '2026-12-11T06:00:00Z' }))

    // Viewing completed job moves it below running (Tier 2); viewing failed job keeps it above running (Tier 0)
    jobs.markViewed('j-done')
    jobs.markViewed('j-fail')
    assert.deepEqual(jobs.listJobs().map((j) => j.id), ['j-fail', 'j-run', 'j-done'])

    // Acknowledging error moves failed job to Tier 2 (newest first among Tier 2)
    await jobs.controlJob('j-fail', 'ack_error')
    assert.deepEqual(jobs.listJobs().map((j) => j.id), ['j-run', 'j-done', 'j-fail'])

    jobs.stop()
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deleteJob on active SSH workflow removes job, persists pending stop, retries while disconnected, and drains on reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-job-del-'))
  try {
    const db = new StateDatabase(dir)
    const now = '2026-12-11T10:00:00Z'
    db.upsertResource({
      id: 'cluster-slurm',
      name: 'Slurm Cluster',
      kind: 'ssh',
      scheduler: 'slurm',
      ssh: {
        host: 'hpc.example.edu',
        port: 22,
        username: 'scientist',
        authMode: 'interactive_2fa',
        remoteWorkspaceRoot: '/scratch/scientist',
      },
      toolEnvs: {},
      createdAt: now,
      updatedAt: now,
    })

    let sshConnected = false
    const execCalls: Array<{ resourceId: string; command: string }> = []
    const mockSsh = {
      checkAlive: async (resourceId: string) => ({
        resourceId,
        state: sshConnected ? ('connected' as const) : ('disconnected' as const),
      }),
      exec: async (resourceId: string, command: string) => {
        execCalls.push({ resourceId, command })
        return { exitCode: 0, stdout: 'AIMLAB_STOP_OK\n', stderr: '', output: 'AIMLAB_STOP_OK\n' }
      },
    }

    const { JobService } = await import('../src/jobs/service.ts')
    const events: any[] = []
    const jobs = new JobService(db, mockSsh as any, (ev) => events.push(ev))

    db.upsertJob(makeJob({
      id: 'job-wf-active',
      attemptId: 'att-wf',
      kind: 'workflow',
      title: '17-node DAG',
      resourceId: 'cluster-slurm',
      scheduler: 'slurm',
      status: 'running',
      submittedAt: now,
      nodes: [
        {
          nodeId: 'n1',
          label: 'MD Stage',
          toolId: 'gpumd',
          resourceId: 'cluster-slurm',
          scheduler: 'slurm',
          schedulerJobId: '5001',
          attemptId: 'att-wf-n1',
          localDir: join(dir, 'n1'),
          remoteDir: '/scratch/scientist/n1',
          status: 'running',
          paramsSnapshot: [],
          concreteFiles: [],
          outputs: [],
        },
        {
          nodeId: 'n2',
          label: 'Analysis Stage',
          toolId: 'pygas',
          resourceId: 'cluster-slurm',
          scheduler: 'slurm',
          schedulerJobId: '5002',
          attemptId: 'att-wf-n2',
          localDir: join(dir, 'n2'),
          remoteDir: '/scratch/scientist/n2',
          status: 'queued',
          paramsSnapshot: [],
          concreteFiles: [],
          outputs: [],
        },
        {
          nodeId: 'n3',
          label: 'Post Stage',
          toolId: 'plot',
          resourceId: 'cluster-slurm',
          scheduler: 'slurm',
          attemptId: 'att-wf-n3',
          localDir: join(dir, 'n3'),
          remoteDir: '/scratch/scientist/n3',
          status: 'pending',
          paramsSnapshot: [],
          concreteFiles: [],
          outputs: [],
        },
      ],
    }))

    // Delete while SSH is disconnected -> job vanishes immediately, pending stop stays persisted
    const delRes = jobs.deleteJob('job-wf-active')
    assert.equal(delRes.deleted, true)
    assert.equal(delRes.wasActive, true)
    assert.equal(delRes.backgroundStopQueued, true)
    assert.equal(db.getJob('job-wf-active'), null)
    assert.ok(events.some((e) => e.type === 'job.deleted' && e.jobId === 'job-wf-active'))

    // Wait a tick for async background processPendingStops attempt while disconnected
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(execCalls.length, 0)
    const pendingBefore = db.listPendingJobStops()
    assert.equal(pendingBefore.length, 1)
    assert.deepEqual(pendingBefore[0].schedulerJobIds, ['5001', '5002'])
    assert.ok(pendingBefore[0].attemptIds.includes('att-wf'))
    assert.ok(pendingBefore[0].attemptIds.includes('att-wf-n3'))
    assert.match(pendingBefore[0].lastError || '', /断开/)

    // Now SSH reconnects -> onResourceReconnected drains pending stop with full scheduler sweep
    sshConnected = true
    await jobs.onResourceReconnected('cluster-slurm')
    assert.equal(execCalls.length, 1)
    assert.match(execCalls[0].command, /scancel 5001 5002/)
    assert.match(execCalls[0].command, /aimlab:att-wf/)
    assert.match(execCalls[0].command, /aimlab:att-wf-n3/)
    assert.equal(db.listPendingJobStops().length, 0)

    jobs.stop()
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
