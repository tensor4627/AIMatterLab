/// <reference path="../src/client/react-shim.d.ts" />
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { clientApi } from '../src/client/api.ts'
import { registerAimlabHttpApi, type HttpRuntimeDeps } from '../src/host/http-api.ts'
import type { TransferProgress } from '../src/shared/types.ts'
import { relayFiles } from '../src/ssh/relay-files.ts'
import { SshManager } from '../src/ssh/transport.ts'
import type { WinRelaySession } from '../src/ssh/win-relay.ts'
import type { StateDatabase } from '../src/storage/db.ts'
import { invokeHttp, type HttpRoute } from './host-http.ts'

test('relay progress counts only acknowledged upload bytes and validated download writes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aimlab-progress-'))
  const local = join(root, 'out.bin')
  t.after(() => { unlinkSync(local); rmdirSync(root) })
  const data = Buffer.alloc(2048, 8)
  let bad = false
  const files = relayFiles(async () => {}, () => 1, ([op, id, offset, value]) => {
    if (op === 'fput') files.dispatch(['fok', id, op, 0])
    if (op === 'fdata') files.dispatch(['fok', id, op, bad ? -1 : Number(offset) + Buffer.from(String(value), 'base64').length])
    if (op === 'fend') files.dispatch(['fok', id, op, data.length])
    if (op === 'fget') files.dispatch(['fready', id, data.length])
    if (op === 'fnext' && !offset) {
      files.dispatch(['data', id, data.toString('base64')])
      files.dispatch(['fmore', id, data.length])
    } else if (op === 'fnext') files.dispatch(['fdone', id, data.length, createHash('sha256').update(data).digest('hex')])
  }, () => {})
  const upload: number[] = []
  const send = () => files.putStream(Readable.from([data]), 'remote', 2000, undefined, (bytes) => upload.push(bytes))
  await send()
  assert.deepEqual(upload, [0, 1536, 2048, 2048])
  const downloaded: unknown[] = []
  await files.getFile('remote', local, 2000, undefined, (...args) => downloaded.push(args))
  assert.deepEqual(downloaded, [[0, 2048], [2048, 2048], [2048, 2048, true]])
  assert.deepEqual(readFileSync(local), data)
  bad = true
  upload.length = 0
  await assert.rejects(send(), /ACK offset mismatch/)
  assert.deepEqual(upload, [0])
})

test('relay refuses empty or incomplete tar output before fend but allows empty regular files', async () => {
  const calls: unknown[] = []
  const files = relayFiles(async () => {}, () => 1, ([op, id, offset, data]) => {
    calls.push(op)
    const bytes = op === 'fdata' ? Number(offset) + Buffer.from(String(data), 'base64').length : 0
    files.dispatch(['fok', id, op, bytes])
  }, ([op]) => calls.push(op))
  for (const [actual, expected] of [[0, 0], [0, 10240], [10, 100]]) {
    calls.length = 0
    const source = Readable.from([Buffer.alloc(actual)])
    await assert.rejects(files.putStream(source, 'target', 2000, Promise.resolve(expected)), /归档长度异常/)
    assert.equal(calls.at(-1), 'fabort')
    assert.ok(!calls.includes('fend'))
  }
  calls.length = 0
  assert.deepEqual(await files.putStream(Readable.from([]), 'empty.txt'), { bytes: 0 })
  assert.deepEqual(calls, ['fput', 'fend'])
})

test('one transfer POST streams only to the initiator and retains legacy JSON receipts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aimlab-transfer-api-'))
  const localPath = join(root, 'input.bin')
  writeFileSync(localPath, 'data')
  t.after(() => { unlinkSync(localPath); rmdirSync(root) })
  const resource = { id: 'ssh', kind: 'ssh', ssh: { host: 'example.invalid', bastionMenu: true } }
  const manager = new SshManager({ getResource: () => resource } as unknown as StateDatabase, () => {})
  let uploads = 0
  const relay: Partial<WinRelaySession> = {
    isReady: () => true, check: async () => {},
    async putFile(_local, remote, _timeout, beforeCommit, progress) {
      uploads++
      progress?.(0)
      progress?.(4)
      beforeCommit?.()
      progress?.(4, undefined, true)
      if (remote === 'fail') throw new Error('校验失败')
      return { bytes: 4 }
    },
  }
  t.mock.method(manager, 'getRelay', () => relay as WinRelaySession)
  const routes: HttpRoute[] = []
  const dispose = registerAimlabHttpApi({
    commands: { register: () => () => {} },
    webServer: { register: (route: HttpRoute) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => undefined },
  }, {
    ssh: () => manager, subscribe: () => () => {},
  } as unknown as HttpRuntimeDeps)
  t.after(dispose)
  const endpoint = '/aimlab/ssh/transfer'
  const payload = { resourceId: 'ssh', localPath, remotePath: 'out', direction: 'upload' }
  const receipt = { ok: true, bytes: 4, method: 'relay-native-stream' }
  assert.deepEqual((await invokeHttp(routes, 'POST', endpoint, payload)).json(), receipt)
  const streamRoutes = routes.map<HttpRoute>((route) => ({
    ...route, handler: (req, res) => {
      req.headers.accept = 'application/x-ndjson'
      return route.handler(req, res)
    },
  }))
  for (const remotePath of ['out', 'fail']) {
    const response = await invokeHttp(streamRoutes, 'POST', endpoint, { ...payload, remotePath })
    assert.match(response.headers['content-type'], /ndjson/)
    const frames = response.body.trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(frames[0].progress.totalBytes, 4)
    assert.equal(frames.at(-2).progress.stage, 'verify')
    assert.equal(frames.at(-2).progress.bytes, 4)
    assert.deepEqual(frames.at(-1), remotePath === 'fail' ? { error: '校验失败' } : receipt)
  }
  assert.equal(uploads, 3)
})

test('transfer client handles split UTF-8 frames, unknown totals and missing receipts without retrying', async (t) => {
  const progress: TransferProgress[] = []
  const start = { stage: 'archive', bytes: 22, elapsedMs: 300 }
  const receipt = { ok: true as const, bytes: 22, method: 'relay-native-tar' }
  let final = JSON.stringify(receipt)
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (final === 'legacy') return Response.json(receipt)
    const payload = Buffer.from(JSON.stringify({ progress: start }) + '\n' + final)
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of payload) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } })
  })
  const run = () => clientApi.transferFile('ssh', 'upload', 'local', 'remote', (p) => progress.push(p))
  assert.deepEqual(await run(), receipt)
  assert.deepEqual(progress, [start])
  final = JSON.stringify({ error: '未解包' })
  await assert.rejects(run(), /未解包/)
  final = ''
  await assert.rejects(run(), /未收到传输完成回执/)
  final = 'legacy'
  assert.deepEqual(await run(), receipt)
  assert.equal(fetch.mock.callCount(), 4)
})
