import assert from 'node:assert/strict'
import test from 'node:test'
import { selectComposerPillState, selectRevisionJob } from '../src/client/composer-pill-state.ts'

type Workflows = Parameters<typeof selectComposerPillState>[2]
type Job = Parameters<typeof selectComposerPillState>[3][number]

const earlier = '2026-12-11T08:00:00.000Z'
const later = '2026-12-11T09:00:00.000Z'
const workflow = { id: 'flow', sessionId: 'session-a', createdAt: earlier, updatedAt: later }
const olderWorkflow = { ...workflow, id: 'older-flow', updatedAt: earlier }

test('Flow diagram uses only the latest submission for this revision and session, irrespective of alert ordering', () => {
  const flow = { ...workflow, revision: 4 }
  const current = { ...job('running'), workflowRevision: 4 }
  const old = { ...current, id: 'old', submittedAt: earlier, status: 'failed' as const }
  const unrelated = [
    job('completed'), { ...current, workflowRevision: 3 }, { ...current, sessionId: 'session-b' },
    { ...current, workflowId: 'other-flow' }, { ...current, kind: 'single' as const },
  ]
  assert.equal(selectRevisionJob(flow, unrelated), undefined)
  assert.equal(selectRevisionJob(flow, [old, ...unrelated, current]), current)
  assert.equal(selectRevisionJob(flow, [current, old]), current)
  assert.equal(selectRevisionJob({ ...flow, revision: 5 }, [current]), undefined)
})

function job(status: Job['status'], extra: Partial<Job> = {}): Job {
  return {
    id: 'job', workflowId: workflow.id, sessionId: workflow.sessionId, kind: 'workflow',
    status, errorHandled: false, submittedAt: later, nodes: [], ...extra,
  }
}

function select(jobs: readonly Job[], workflows: Workflows = [workflow]) {
  return selectComposerPillState(true, 'session-a', workflows, jobs)
}

test('switch state stays off until enabled and an empty enabled session is blue', () => {
  assert.equal(selectComposerPillState(false, 'session-a', [workflow], [job('failed')]), 'off')
  assert.equal(select([], []), 'enabled')
  assert.equal(select([]), 'ready')
})

test('only workflow jobs belonging to the current session and a known workflow affect its pill', () => {
  const jobs = [
    job('failed', { sessionId: 'session-b' }),
    job('unknown', { workflowId: 'missing' }),
    job('running', { kind: 'single' }),
    job('completed', { kind: 'custom' }),
  ]
  assert.equal(select(jobs, [{ ...workflow, sessionId: 'session-b' }]), 'enabled')
  assert.equal(select(jobs), 'ready')
})

test('only active execution breathes; waiting jobs stay solid green', () => {
  for (const status of ['pending', 'submitting', 'queued'] as const) {
    assert.equal(select([job(status)]), 'ready')
  }
  assert.equal(select([job('running')]), 'running')
  assert.equal(select([job('queued', { nodes: [{ status: 'running' }] })]), 'running')
  assert.equal(select([job('queued'), job('running', { workflowId: olderWorkflow.id })], [workflow, olderWorkflow]), 'running')
})

test('unresolved failures and unknown receipts take priority until acknowledged', () => {
  assert.equal(select([job('running', { nodes: [{ status: 'failed' }] })]), 'exception')
  assert.equal(select([job('unknown', { workflowId: olderWorkflow.id }), job('running')], [workflow, olderWorkflow]), 'exception')
  assert.equal(select([job('failed', { errorHandled: true, nodes: [{ status: 'running' }] })]), 'running')
  assert.equal(select([job('failed', { errorHandled: true })]), 'ready')
})

test('requested and confirmed cancellation stop the pulse even with stale node statuses', () => {
  assert.equal(select([job('unknown', { cancelRequestedAt: later, nodes: [{ status: 'unknown' }] })]), 'ready')
  assert.equal(select([job('cancelled', { nodes: [{ status: 'failed' }, { status: 'running' }] })]), 'ready')
})

test('partial failure takes priority until acknowledged, then only running nodes pulse', () => {
  const partial = job('partial_failed', { nodes: [{ status: 'failed' }, { status: 'running' }] })
  assert.equal(select([partial]), 'exception')
  assert.equal(select([{ ...partial, errorHandled: true }]), 'running')
  assert.equal(select([{ ...partial, errorHandled: true, nodes: [{ status: 'failed' }, { status: 'queued' }] }]), 'ready')
  assert.equal(select([{ ...partial, cancelRequestedAt: later }]), 'ready')
})

test('successful completion is blue with the completion state unless other work takes precedence', () => {
  const completed = job('completed', { id: 'newer' })
  const olderRun = job('running', { submittedAt: earlier })
  assert.equal(select([completed]), 'completed')
  assert.equal(select([completed, olderRun]), 'running')
  assert.equal(select([olderRun, completed]), 'running')
  assert.equal(select([job('completed', { workflowId: olderWorkflow.id })], [workflow, olderWorkflow]), 'ready')
  assert.equal(select([job('completed', { submittedAt: earlier }), job('cancelled')]), 'ready')
  const previousFailure = job('failed', { submittedAt: earlier, errorHandled: true, nodes: [{ status: 'pending' }] })
  assert.equal(select([previousFailure, completed]), 'completed')
})
