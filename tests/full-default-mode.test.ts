import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { DshPluginContext } from '../src/host/dsh-types.ts'
import { apply as applyHost } from '../src/host/index.ts'
import { StateDatabase } from '../src/storage/db.ts'
import { invokeHttp, type HttpRoute } from './host-http.ts'

const { hostOptions } = createRequire(import.meta.url)('../desktop/host.cjs')

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'aml-full-mode-'))
  const saved = { AIMLAB_DATA_DIR: process.env.AIMLAB_DATA_DIR, AIMLAB_DEFAULT_MODE: process.env.AIMLAB_DEFAULT_MODE }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  const inherited = { AIMLAB_DEFAULT_MODE: '0', aimlab_default_mode: '0', AIMLAB_DATA_DIR: 'outside' }
  const { options: { env } } = hostOptions(join(home, 'runtime'), home, inherited)
  assert.equal(env.AIMLAB_DATA_DIR, join(home, 'science'))
  process.env.AIMLAB_DATA_DIR = env.AIMLAB_DATA_DIR
  return { home, env, inherited }
}

test('Full supplies its own science default and ignores conflicting inherited settings', t => {
  const { env, inherited } = fixture(t)
  assert.equal(env.AIMLAB_DEFAULT_MODE, '1')
  assert.equal(env.aimlab_default_mode, undefined)
  assert.equal(inherited.AIMLAB_DEFAULT_MODE, '0')
  assert.equal(inherited.AIMLAB_DATA_DIR, 'outside')
})

test('the database captures the host default once and keeps independent plugin sessions off', t => {
  const { home } = fixture(t)
  delete process.env.AIMLAB_DEFAULT_MODE
  const plugin = new StateDatabase(join(home, 'plugin'))
  try {
    assert.equal(plugin.getSessionMode('shared'), false)
    assert.equal(plugin.setSessionMode('shared', false), false)
    process.env.AIMLAB_DEFAULT_MODE = '1'
    const full = new StateDatabase()
    try {
      assert.equal(plugin.getSessionMode('shared'), false)
      process.env.AIMLAB_DEFAULT_MODE = '0'
      assert.equal(full.getSessionMode('shared'), true)
      assert.equal(plugin.setSessionMode('shared', true), true)
      assert.equal(full.setSessionMode('shared', false), true)
      assert.equal(plugin.getSessionMode('shared'), true)
      assert.equal(full.getSessionMode('shared'), false)
    } finally {
      full.close()
    }
  } finally {
    plugin.close()
  }
})

test('Full persists an explicit zero and restores each session after reopening SQLite', t => {
  fixture(t)
  process.env.AIMLAB_DEFAULT_MODE = '1'
  const db = new StateDatabase()
  try {
    assert.equal(db.getSessionMode(''), false)
    assert.equal(db.getSessionMode('first'), true)
    assert.equal(db.setSessionMode('first', true), false)
    assert.equal(db.db.prepare('SELECT enabled FROM session_modes WHERE session_id = ?').get('first'), undefined)
    assert.equal(db.setSessionMode('first', false), true)
    assert.equal(db.setSessionMode('first', false), false)
    assert.equal(db.db.prepare('SELECT enabled FROM session_modes WHERE session_id = ?').get('first')?.enabled, 0)
    assert.equal(db.getSessionMode('second'), true)
  } finally {
    db.close()
  }
  const reopened = new StateDatabase()
  try {
    assert.equal(reopened.getSessionMode('first'), false)
    assert.equal(reopened.getSessionMode('second'), true)
    assert.equal(reopened.setSessionMode('first', true), true)
    assert.equal(reopened.setSessionMode('first', true), false)
    assert.equal(reopened.setSessionMode('second', false), true)
  } finally {
    reopened.close()
  }
  const again = new StateDatabase()
  try {
    assert.equal(again.getSessionMode('first'), true)
    assert.equal(again.db.prepare('SELECT enabled FROM session_modes WHERE session_id = ?').get('first')?.enabled, 1)
    assert.equal(again.getSessionMode('second'), false)
    assert.equal(again.getSessionMode('new'), true)
  } finally {
    again.close()
  }
})

test('Full HTTP mode, DSH prompt and change notifications agree from the first turn', async t => {
  const { env } = fixture(t)
  assert.equal(env.AIMLAB_DEFAULT_MODE, '1')
  process.env.AIMLAB_DEFAULT_MODE = env.AIMLAB_DEFAULT_MODE
  type Prompt = Parameters<NonNullable<NonNullable<DshPluginContext['systemPrompt']>['context']>>[0]
  const routes: HttpRoute[] = []
  const prompts: Prompt[] = []
  const dispose: Array<() => void> = []
  try {
    applyHost({
      commands: { register: () => () => {} },
      systemPrompt: { context(def) { prompts.push(def); return () => {} } },
      webServer: { register(route) { routes.push(route); return () => {} } },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }), requestRejection: () => undefined },
      on(_event, callback) { dispose.push(callback); return () => {} },
    })
    const stream = await invokeHttp(routes, 'GET', '/aimlab/events')
    const mode = async (enabled: boolean) =>
      (await invokeHttp(routes, 'POST', '/aimlab/mode', { sessionId: 'first', enabled })).json()
    const prompt = (id: string) => prompts[0].text({ session: { id } })
    assert.deepEqual((await invokeHttp(routes, 'GET', '/aimlab/mode?sessionId=first')).json(), { enabled: true })
    assert.match(prompt('first'), /AIMatterLab/)
    assert.equal(prompts[0].text({}), '')
    assert.deepEqual(await mode(true), { enabled: true })
    assert.deepEqual(await mode(false), { enabled: false })
    assert.equal(prompt('first'), '')
    assert.match(prompt('second'), /AIMatterLab/)
    assert.deepEqual(await mode(false), { enabled: false })
    assert.deepEqual(await mode(true), { enabled: true })
    assert.match(prompt('first'), /AIMatterLab/)
    const events = stream.body.split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).filter(event => event.type === 'mode.updated')
    assert.deepEqual(events.map(e => [e.sessionId, e.enabled]), [['first', false], ['first', true]])
  } finally {
    for (const close of dispose) close()
  }
})
