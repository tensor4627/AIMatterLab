import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { invokeHttp, type HttpRoute } from './host-http.ts'
import test from 'node:test'
import type { DshPluginContext } from '../src/host/dsh-types.ts'
import { apply as applyHost } from '../src/host/index.ts'
import type { JobRecord, WorkflowRecord } from '../src/shared/types.ts'
import { StateDatabase } from '../src/storage/db.ts'

test('session modes default off, preserve toggles across reopen and report only actual changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-modes-db-'))
  try {
    const db = new StateDatabase(dir)
    try {
      assert.equal(db.getSessionMode('first'), false)
      assert.equal(db.setSessionMode('first', false), false)
      assert.equal(db.setSessionMode('first', true), true)
      assert.equal(db.setSessionMode('first', true), false)
    } finally {
      db.close()
    }

    const reopened = new StateDatabase(dir)
    try {
      assert.equal(reopened.getSessionMode('first'), true)
      assert.equal(reopened.getSessionMode('second'), false)
      assert.equal(reopened.setSessionMode('first', false), true)
      assert.equal(reopened.getSessionMode('first'), false)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('owner-only session mode refreshes DSH context and emits persisted changes with a scoped activity snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-modes-host-'))
  const previousDataDir = process.env.AIMLAB_DATA_DIR
  process.env.AIMLAB_DATA_DIR = dir

  type Prompt = Parameters<NonNullable<NonNullable<DshPluginContext['systemPrompt']>['context']>>[0]
  const routes: HttpRoute[] = []
  const prompts: Prompt[] = []
  type Include = NonNullable<NonNullable<DshPluginContext['tools']>['include']>
  let source!: Parameters<Include>[0]
  const first = { session: { id: 'first' } }
  const other = { session: { id: 'other' } }
  const dispose: Array<() => void> = []
  let auth: 'owner' | 'delegated' | 401 | 503 = 'owner'
  let allowDelegatedEvents = false
  const ctx: DshPluginContext = {
    commands: { register: () => () => {} },
    tools: {
      register() { assert.fail('Registering global definitions would bypass scoped discovery') },
      include(definitions) { source = definitions; return () => {} },
    },
    systemPrompt: {
      context(def) { prompts.push(def); return () => {} },
      section() { assert.fail('Runtime context already registered') },
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
    connection: {
      admit: () => typeof auth === 'number' ? { rejection: auth } : { peer: { principal: { kind: auth } } },
      requestRejection: () => auth === 401 ? 401 : auth === 'delegated' && !allowDelegatedEvents ? 403 : undefined,
    },
    on(_event, callback) { dispose.push(callback); return () => {} },
  }

  try {
    applyHost(ctx)
    assert.equal(routes.length, 1)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].required, true)

    const invoke = (method: string, url: string, payload?: unknown) => invokeHttp(routes, method, url, payload)

    const stream = await invoke('GET', '/aimlab/events')
    assert.equal(stream.statusCode, 200)
    assert.equal((await invoke('GET', '/aimlab/bootstrap?sessionId=first')).statusCode, 200)
    assert.deepEqual((await invoke('GET', '/aimlab/mode?sessionId=first')).json(), { enabled: false })
    assert.deepEqual(source.getAll(first), [])
    assert.equal(source.get('aimlab_job', first), undefined)
    assert.equal(prompts[0].text({ session: { id: 'first' } }), '')
    assert.equal((await invoke('GET', '/aimlab/mode?sessionId=%00')).statusCode, 400)
    assert.equal((await invoke('POST', '/aimlab/mode', { sessionId: 'first', enabled: 'true' })).statusCode, 400)

    auth = 401
    assert.equal((await invoke('POST', '/aimlab/mode', { sessionId: 'first', enabled: true })).statusCode, 401)
    auth = 'delegated'
    assert.equal((await invoke('GET', '/aimlab/mode?sessionId=first')).statusCode, 403)
    assert.equal((await invoke('GET', '/aimlab/activity?sessionId=first')).statusCode, 403)
    assert.equal((await invoke('GET', '/aimlab/bootstrap?sessionId=first')).statusCode, 403)
    allowDelegatedEvents = true
    const delegatedStream = await invoke('GET', '/aimlab/events')
    assert.equal(delegatedStream.statusCode, 200)
    auth = 503
    assert.equal((await invoke('GET', '/aimlab/mode?sessionId=first')).statusCode, 503)
    auth = 'owner'

    const now = '2026-12-11T00:00:00.000Z'
    const fixtureDb = new StateDatabase(dir)
    const workflow = (id: string, sessionId: string): WorkflowRecord => ({
      id, sessionId, workspaceRoot: dir, title: id, revision: 1, nodes: [], edges: [], annotations: [], createdAt: now, updatedAt: now,
    })
    const job = (id: string, sessionId: string, kind: JobRecord['kind'], workflowId?: string): JobRecord => ({
      id, attemptId: id, sessionId, kind, workflowId, title: id, resourceId: 'local', scheduler: 'direct', localDir: dir,
      status: 'completed', needsAttention: false, errorHandled: false, lastViewedAt: null, lastObservedAt: null,
      nodes: [], submittedAt: now, updatedAt: now,
    })
    try {
      fixtureDb.upsertWorkflow(workflow('draft-first', 'first'))
      fixtureDb.upsertWorkflow(workflow('draft-other', 'other'))
      fixtureDb.upsertJob(job('run-first', 'first', 'workflow', 'draft-first'))
      fixtureDb.upsertJob(job('run-other', 'other', 'workflow', 'draft-other'))
      fixtureDb.upsertJob(job('single-first', 'first', 'single'))

      assert.deepEqual((await invoke('POST', '/aimlab/mode', { sessionId: 'first', enabled: true })).json(), { enabled: true })
      assert.equal(fixtureDb.getSessionMode('first'), true)
      const active = source.getAll(first)
      assert.deepEqual(active.map((tool) => tool.name), ['aimlab_workflow', 'aimlab_job', 'aimlab_ssh'])
      assert.equal(source.get('aimlab_job', first), active[1])
      assert.deepEqual(source.getAll(), [])
      assert.deepEqual(source.getAll(other), [])
      assert.equal(source.get('aimlab_job', other), undefined)
      assert.equal(prompts[0].text({ scope: first }), prompts[0].text(first))
      assert.match(prompts[0].text({ session: { id: 'first' } }), /draft-first/)
      assert.doesNotMatch(prompts[0].text({ session: { id: 'first' } }), /draft-other/)
      assert.equal(prompts[0].text({ session: { id: 'other' } }), '')
      assert.equal(prompts[0].text({}), '')
      assert.deepEqual((await invoke('GET', '/aimlab/mode?sessionId=other')).json(), { enabled: false })
      assert.deepEqual((await invoke('POST', '/aimlab/mode', { sessionId: 'first', enabled: true })).json(), { enabled: true })

      const activity = (await invoke('GET', '/aimlab/activity?sessionId=first')).json()
      assert.deepEqual(activity.workflows.map((entry: WorkflowRecord) => entry.id), ['draft-first'])
      assert.deepEqual(activity.jobs.map((entry: JobRecord) => entry.id), ['run-first'])
      assert.equal(activity.eventSequence, 1)

      assert.deepEqual((await invoke('POST', '/aimlab/mode', { sessionId: 'first', enabled: false })).json(), { enabled: false })
      assert.equal(fixtureDb.getSessionMode('first'), false)
      assert.deepEqual(source.getAll(first), [])
      assert.equal(source.get('aimlab_job', first), undefined)
      assert.equal(prompts[0].text({ session: { id: 'first' } }), '')
      const updates = stream.body.split('\n').filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6))).filter((event) => event.type === 'mode.updated')
      assert.deepEqual(updates, [
        { type: 'mode.updated', sessionId: 'first', enabled: true, eventSequence: 1 },
        { type: 'mode.updated', sessionId: 'first', enabled: false, eventSequence: 2 },
      ])
      assert.doesNotMatch(delegatedStream.body, /mode\.updated/)
    } finally {
      fixtureDb.close()
    }
  } finally {
    for (const cleanup of dispose) cleanup()
    if (previousDataDir === undefined) delete process.env.AIMLAB_DATA_DIR
    else process.env.AIMLAB_DATA_DIR = previousDataDir
    rmSync(dir, { recursive: true, force: true })
  }
})
