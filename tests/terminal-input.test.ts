/// <reference path="../src/client/react-shim.d.ts" />

import assert from 'node:assert/strict'
import test from 'node:test'
import { clientApi } from '../src/client/api.ts'

type TerminalInput = { readonly termId: string; readonly data: string }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => { resolve = accept })
  return { promise, resolve }
}

test('terminal input preserves bytes and order without blocking a different terminal', async (t) => {
  const first = { termId: 'ordered', data: ' a粤💡 ' }
  const edit = { termId: 'ordered', data: '\x7f!' }
  const enter = { termId: 'ordered', data: '\r' }
  const other = { termId: 'other', data: 'independent' }
  const firstDelivery = deferred<void>()
  const delivered: TerminalInput[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/aimlab/terminals/input')
    const input = JSON.parse(String(init.body)) as TerminalInput
    if (input.data === first.data) await firstDelivery.promise
    delivered.push(input)
    return Response.json({ ok: true })
  })

  const send = ({ termId, data }: TerminalInput) => clientApi.sendTerminalInput(termId, data)
  const pending = [send(first), send(edit), send(enter), send(other)]
  try {
    await pending[3]
    assert.deepEqual(delivered, [other])
  } finally {
    firstDelivery.resolve()
    await Promise.allSettled(pending)
  }
  await Promise.all(pending)
  assert.deepEqual(delivered, [other, first, edit, enter])
})

test('failed input is never retried and queued Enter is discarded before new input', async (t) => {
  const sent: TerminalInput[] = []
  const failedResponse = deferred<Response>()
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body)) as TerminalInput
    sent.push(input)
    return input.data === 'fixture' ? failedResponse.promise : Promise.resolve(Response.json({ ok: true }))
  })

  const termId = 'recoverable'
  const pending = Promise.allSettled([
    clientApi.sendTerminalInput(termId, 'fixture'),
    clientApi.sendTerminalInput(termId, '\r'),
  ])
  failedResponse.resolve(Response.json({}, { status: 503 }))

  assert.deepEqual((await pending).map((result) => result.status), ['rejected', 'rejected'])
  await clientApi.sendTerminalInput(termId, '\x15')
  assert.deepEqual(sent, [{ termId, data: 'fixture' }, { termId, data: '\x15' }])
})
