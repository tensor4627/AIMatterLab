import assert from 'node:assert/strict'
import test from 'node:test'
import { selectPillWorkflowStatus } from '../src/client/composer-pill-state.ts'

type Workflows = Parameters<typeof selectPillWorkflowStatus>[1]
type Job = Parameters<typeof selectPillWorkflowStatus>[2][number]
const oldTime = '2026-12-11T08:00:00.000Z'
const newTime = '2026-12-11T09:00:00.000Z'
const workflow = { id: 'flow', sessionId: 'session-a', createdAt: oldTime, updatedAt: newTime } as const
const oldWorkflow = { ...workflow, id: 'older-flow', updatedAt: oldTime }
const otherWorkflow = { ...workflow, sessionId: 'session-b' }

function job(status: Job['status'], patch: Partial<Job> = {}): Job {
  return {
    id: 'job', workflowId: workflow.id, sessionId: workflow.sessionId, kind: 'workflow',
    status, errorHandled: false, submittedAt: newTime, nodes: [], ...patch,
  }
}

const select = (jobs: readonly Job[], workflows: Workflows = [workflow]) => selectPillWorkflowStatus('session-a', workflows, jobs)

test('uses only matching session and known workflows, ignoring single and custom jobs', () => {
  const mixed = [
    job('failed', { sessionId: 'session-b' }),
    job('failed', { workflowId: 'missing-flow' }),
    job('failed', { kind: 'single' }),
    job('failed', { kind: 'custom' }),
  ]
  assert.equal(select(mixed, [otherWorkflow]), 'none')
  assert.equal(select(mixed, [otherWorkflow, oldWorkflow, workflow]), 'ready')
  assert.equal(select(mixed, [otherWorkflow, oldWorkflow, { ...workflow, updatedAt: oldTime, createdAt: newTime }]), 'ready')
})

test('new submissions do not hide ongoing work; latest terminal status wins otherwise', () => {
  const oldRun = { ...job('running', { submittedAt: oldTime }), updatedAt: '2026-12-12T00:00:00.000Z' }
  const recent = job('completed', { id: 'recent' })
  assert.equal(select([oldRun, recent]), 'running')
  assert.equal(select([recent, oldRun]), 'running')
  assert.equal(select([{ ...oldRun, status: 'cancelled' }, recent]), 'completed')
  assert.equal(select([job('failed', { submittedAt: oldTime }), job('queued', { id: 'recent' })]), 'failed')
})

test('newly edited drafts and live work do not hide unattended jobs in the same session', () => {
  const drafts = [workflow, oldWorkflow]
  const running = job('running', { workflowId: oldWorkflow.id })
  const failed = job('failed', { workflowId: oldWorkflow.id, submittedAt: oldTime })
  assert.equal(select([running], drafts), 'running')
  assert.equal(select([running, failed], drafts), 'failed', 'an earlier failure on the same workflow still needs attention')
  assert.equal(select([job('running'), failed], drafts), 'failed', 'unhandled failures take priority over running work')
  assert.equal(select([job('running'), { ...failed, errorHandled: true }], drafts), 'running')
  assert.equal(select([job('completed', { workflowId: oldWorkflow.id })], drafts), 'ready', 'terminal work elsewhere does not replace the main draft')
})

test('distinguishes waiting, submitting, queued, running, and cancelled', () => {
  for (const status of ['pending', 'submitting', 'queued', 'running', 'completed', 'cancelled'] as const) {
    assert.equal(select([job(status)]), status)
  }
  assert.equal(select([job('queued', { nodes: [{ status: 'completed' }, { status: 'running' }] })]), 'running')
  assert.equal(select([job('cancelled', { nodes: [{ status: 'failed' }] })]), 'cancelled')
  assert.equal(select([job('cancelled'), job('running', { submittedAt: oldTime })]), 'running')
})

test('unhandled job or node exceptions outrank remaining active work; acknowledged errors do not pulse', () => {
  assert.equal(select([job('running', { nodes: [{ status: 'failed' }, { status: 'running' }] })]), 'failed')
  assert.equal(select([job('running', { nodes: [{ status: 'unknown' }, { status: 'running' }] })]), 'unknown')
  assert.equal(select([job('failed', { nodes: [{ status: 'running' }] })]), 'failed')
  assert.equal(select([job('running', { errorHandled: true, nodes: [{ status: 'failed' }] })]), 'running')
  assert.equal(select([job('failed', { errorHandled: true })]), 'handled-failed')
  assert.equal(select([job('failed', { errorHandled: true, nodes: [{ status: 'pending' }] })]), 'handled-failed')
  assert.equal(select([job('unknown', { errorHandled: true })]), 'handled-unknown')
  assert.equal(select([job('unknown', { errorHandled: true, nodes: [{ status: 'running' }] })]), 'handled-unknown')
  assert.equal(select([job('unknown', { nodes: [{ status: 'failed' }] })]), 'unknown')
})
