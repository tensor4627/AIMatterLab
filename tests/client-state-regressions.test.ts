/// <reference path="../src/client/react-shim.d.ts" />

import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'

type ClientApiModule = typeof import('../src/client/api.ts')

async function loadClient(fixture: string): Promise<ClientApiModule> {
  return import(`../src/client/api.ts?${fixture}`)
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

function mockEventStream(t: TestContext): (event: object) => void {
  let stream: FakeEventSource | undefined
  class FakeEventSource {
    onmessage: ((event: { data: string }) => void) | undefined
    constructor() { stream = this }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: FakeEventSource })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  return (event) => {
    assert.ok(stream?.onmessage)
    stream.onmessage({ data: JSON.stringify(event) })
  }
}

function bootstrap(overrides: Record<string, unknown> = {}): Response {
  return Response.json({
    eventSequence: 0,
    settings: {}, skills: [], customTools: [], resources: [], sshStatuses: [], workflows: [],
    jobs: [], pendingStops: [], terminals: [], ...overrides,
  })
}

test('annotation and diagnosis prompts require a confirmed enabled session at dispatch', async (t) => {
  const { sendPromptToSession } = await loadClient('mode-at-dispatch')
  const emit = mockEventStream(t)
  const sent: string[] = []
  const ctx = {
    sessions: { scope: (id: string) => ({ get: () => ({ send: async () => { sent.push(id) } }) }) },
  } as unknown as Parameters<typeof sendPromptToSession>[0]
  const delayed = deferred<Response>()
  const responses = [Response.json({ enabled: false }), Response.json({}), delayed.promise, Response.json({ enabled: true })]
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!)
  const ask = () => sendPromptToSession(ctx, 'current', 'diagnosis')
  assert.match((await ask())!, /未发送/)
  assert.match((await ask())!, /未发送/)
  const race = ask()
  emit({ type: 'mode.updated', sessionId: 'current', enabled: false })
  delayed.resolve(Response.json({ enabled: true }))
  assert.match((await race)!, /未发送/)
  assert.deepEqual(sent, [])
  assert.equal(await ask(), null)
  assert.deepEqual(sent, ['current'])
})

test('terminal input preserves order and other terminals are independent', async (t) => {
  const { clientApi } = await loadClient('input-order')
  const firstResponse = deferred<Response>()
  const sent: Array<{ termId: string; data: string }> = []
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body)) as { termId: string; data: string }
    sent.push(input)
    return input.data === '中🔧' ? firstResponse.promise : Promise.resolve(Response.json({ ok: true }))
  })
  const pending = Promise.all([
    clientApi.sendTerminalInput('login', '中🔧'),
    clientApi.sendTerminalInput('login', '\u007f'),
    clientApi.sendTerminalInput('login', '\r'),
    clientApi.sendTerminalInput('other', 'x'),
  ])
  try {
    await setImmediate()
    assert.deepEqual(sent, [{ termId: 'login', data: '中🔧' }, { termId: 'other', data: 'x' }])
  } finally {
    firstResponse.resolve(Response.json({ ok: true }))
    await pending
  }
  assert.deepEqual(sent.filter((call) => call.termId === 'login').map((call) => call.data), ['中🔧', '\u007f', '\r'])
})

test('failed input drops the queued Enter and allows an explicit fresh entry', async (t) => {
  const { clientApi } = await loadClient('input-failure')
  const firstResponse = deferred<Response>()
  const sent: string[] = []
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body)) as { data: string }
    sent.push(input.data)
    return input.data === 'a' ? firstResponse.promise : Promise.resolve(Response.json({ ok: true }))
  })
  const pending = Promise.allSettled([
    clientApi.sendTerminalInput('login', 'a'),
    clientApi.sendTerminalInput('login', '\r'),
  ])
  firstResponse.resolve(Response.json({ error: 'fixture' }, { status: 503 }))
  assert.deepEqual((await pending).map((result) => result.status), ['rejected', 'rejected'])
  await clientApi.sendTerminalInput('login', 'b')
  assert.deepEqual(sent, ['a', 'b'])
})

test('opening a terminal retains overlapping startup output and an early exit', async (t) => {
  const { clientApi, getStoreSnapshot, refreshBootstrap } = await loadClient('terminal-startup')
  const emit = mockEventStream(t)
  const openResponse = deferred<Response>()
  t.mock.method(globalThis, 'fetch', (url: string) => url.includes('/bootstrap') ? Promise.resolve(bootstrap()) : openResponse.promise)
  await refreshBootstrap('test')
  const opened = clientApi.openTerminal('ssh-login', 'cluster')
  emit({ type: 'terminal.data', termId: 'login', data: 'Password: ', offset: 0 })
  emit({ type: 'terminal.data', termId: 'login', data: '[closed]', offset: 10 })
  emit({ type: 'terminal.exit', termId: 'login', code: 1 })
  openResponse.resolve(Response.json({
    terminal: { termId: 'login', kind: 'ssh-login', resourceId: 'cluster', title: 'login', buffer: 'Password: ', outputOffset: 10, alive: true },
  }))
  const terminal = await opened
  assert.deepEqual([terminal.buffer, terminal.outputOffset, terminal.alive], ['Password: [closed]', 18, false])
  assert.equal(getStoreSnapshot().terminals[0].alive, false)
})

test('relay handoff starts only after the in-flight login input is acknowledged', async (t) => {
  const { clientApi, refreshBootstrap } = await loadClient('handoff-input')
  const sent: string[] = []
  const enterResponse = deferred<Response>()
  const terminal = { termId: 'login', kind: 'ssh-login', resourceId: 'cluster', title: 'login', buffer: '', outputOffset: 0, alive: true }
  t.mock.method(globalThis, 'fetch', (url: string) => {
    sent.push(url)
    if (url === '/aimlab/terminals/input') return enterResponse.promise
    if (url === '/aimlab/ssh/activate') return Promise.resolve(Response.json({ activated: true }))
    return Promise.resolve(bootstrap({ terminals: [terminal] }))
  })
  await refreshBootstrap()
  const write = clientApi.sendTerminalInput('login', '\r')
  const handoff = clientApi.activateRelay('cluster')
  try {
    await setImmediate()
    assert.deepEqual(sent, ['/aimlab/bootstrap', '/aimlab/terminals/input'])
  } finally {
    enterResponse.resolve(Response.json({ ok: true }))
    await Promise.all([write, handoff])
  }
  assert.equal(sent[2], '/aimlab/ssh/activate')
})

test('reconnect refreshes the current session and applies only newer SSE updates', async (t) => {
  const { getStoreSnapshot, refreshBootstrap } = await loadClient('session-bootstrap')
  const emit = mockEventStream(t)
  const oldSession = deferred<Response>()
  const newSession = deferred<Response>()
  const reconnect = deferred<Response>()
  const requests = [oldSession, newSession, reconnect]
  const urls: string[] = []
  const workflow = (id: string) => ({ id, title: id, updatedAt: '2026-12-11T00:00:00Z' })
  t.mock.method(globalThis, 'fetch', (url: string) => {
    urls.push(url)
    const request = requests.shift()
    assert.ok(request)
    return request.promise
  })
  const stale = refreshBootstrap('old')
  const current = refreshBootstrap('new')
  newSession.resolve(bootstrap({ workflows: [workflow('new')] }))
  await current
  oldSession.resolve(bootstrap({ workflows: [workflow('old')] }))
  await stale
  assert.deepEqual(getStoreSnapshot().workflows.map((item) => item.id), ['new'])

  emit({ type: 'ready', ts: 'now' })
  assert.deepEqual(urls, ['/aimlab/bootstrap?sessionId=old', '/aimlab/bootstrap?sessionId=new', '/aimlab/bootstrap?sessionId=new'])
  emit({ type: 'workflow.updated', eventSequence: 4, workflow: { ...workflow('new'), title: 'older' } })
  emit({ type: 'workflow.updated', eventSequence: 6, workflow: workflow('after reconnect') })
  reconnect.resolve(bootstrap({ eventSequence: 5, workflows: [workflow('new')] }))
  await setImmediate()
  emit({ type: 'workflow.updated', eventSequence: 5, workflow: { ...workflow('new'), title: 'delayed' } })
  emit({ type: 'job.updated', eventSequence: 4, job: { id: 'deleted-before-snapshot', status: 'running' } })
  assert.equal(getStoreSnapshot().jobs.length, 0)
  assert.deepEqual(getStoreSnapshot().workflows.map((item) => item.title), ['after reconnect', 'new'])
})
