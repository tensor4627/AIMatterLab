import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const tool = new URL('../tools/plugin-release.mjs', import.meta.url)
const { discoverPluginRelease } = await import(tool.href)
const api = 'https://api.github.com/repos/tensor4627/AIMatterLab/releases'
const published = (tag_name: string) => ({
  tag_name, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z',
})
const expected = (version: string) => ({
  tag: 'dsh-v' + version, version, url: 'https://github.com/tensor4627/AIMatterLab/releases/tag/dsh-v' + version,
})
const invalid = [
  'v8.0.0', 'dsh-full-v9.0.0', 'DSH-v4.0.0', 'dsh-v1.02.3', 'dsh-v01.2.3', 'dsh-v1.2.03',
  'dsh-v1.2', 'dsh-v1.2.3-beta.1', 'dsh-v1.2.3+meta', ' dsh-v1.2.3', 'dsh-v1.2.3\n',
  'dsh-v9007199254740992.0.0', '../main', '',
]
const hidden = [
  { ...published('dsh-v8.7.6'), draft: true },
  { ...published('dsh-v8.7.6'), prerelease: true },
  { ...published('dsh-v8.7.6'), published_at: null },
  { ...published('dsh-v8.7.6'), published_at: 'not a date' },
  { tag_name: 'dsh-v8.7.6' },
]

test('plugin discovery compares stable versions across all pages and keeps GH_TOKEN on the API host', async () => {
  let page = 0
  const found = await discoverPluginRelease({
    token: 'test-only',
    request: async (url: string, init: RequestInit) => {
      assert.equal(url, api + '?per_page=100&page=' + ++page)
      assert.equal(init.method, 'GET')
      assert.equal(init.redirect, 'error')
      assert.equal(init.credentials, 'omit')
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test-only')
      if (page === 1) return Response.json([...invalid.map(published), ...hidden, published('dsh-v1.9.99')], {
        headers: { link: '<https://other.invalid/somewhere>; rel="next"' },
      })
      if (page <= 6) return Response.json(Array(100).fill(published('dsh-v1.10.9')))
      return Response.json([
        { ...published('dsh-v1.10.10'), html_url: 'https://other.invalid/', published_at: '2025-01-01T00:00:00Z' },
        published('dsh-v0.100.1'), published('dsh-v1.2.3'),
      ])
    },
  })
  assert.equal(page, 7)
  assert.deepEqual(found, expected('1.10.10'))
})

test('empty public discovery is distinct from an API error and sends no empty authorization header', async () => {
  const empty = await discoverPluginRelease({
    token: '',
    request: async (_url: string, init: RequestInit) => {
      assert.equal(new Headers(init.headers).has('Authorization'), false)
      return Response.json([...hidden, ...invalid.map(published), null])
    },
  })
  assert.deepEqual(empty, { tag: '', version: '', url: '' })
  for (const response of [Response.json({}), new Response('invalid'), new Response(null, { status: 403 })]) {
    await assert.rejects(discoverPluginRelease({ token: '', request: async () => response }))
  }
  let page = 0
  await assert.rejects(discoverPluginRelease({
    token: '',
    request: async () => ++page === 1 ? Response.json(Array(100).fill(published('dsh-v0.1.1'))) : new Response(null, { status: 500 }),
  }), /HTTP 500/)
})

test('manual plugin release lookup requires an exact published tag, with no default fallback', async () => {
  const tag = 'dsh-v8.7.6'
  const result = await discoverPluginRelease({
    token: '', tag, request: async (url: string) => {
      assert.equal(url, api + '/tags/' + tag)
      return Response.json(published(tag))
    },
  })
  assert.deepEqual(result, expected('8.7.6'))
  for (const row of [...hidden, published('dsh-v8.7.7')]) {
    await assert.rejects(discoverPluginRelease({ token: '', tag, request: async () => Response.json(row) }))
  }
  await assert.rejects(discoverPluginRelease({ token: '', tag, request: async () => new Response(null, { status: 404 }) }), /HTTP 404/)
  for (const bad of invalid) {
    await assert.rejects(discoverPluginRelease({ token: '', tag: bad, request: assert.fail }), /Expected a stable/)
  }
})

test('the CLI emits a single JSON line and keeps credentials out of errors', () => {
  const token = 'synthetic-test-secret'
  function run(mock: string, args: string[] = []) {
    const preload = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => { ' + mock + ' }')
    const proc = spawnSync(process.execPath, ['--import', preload, fileURLToPath(tool), ...args], {
      windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, GH_TOKEN: token },
    })
    assert.ifError(proc.error)
    assert.ok(!proc.stdout.includes(token) && !proc.stderr.includes(token))
    return proc
  }
  const ok = run('return Response.json(' + JSON.stringify(published('dsh-v0.1.17')) + ')', ['--tag', 'dsh-v0.1.17'])
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout.replaceAll('\r\n', '\n'), JSON.stringify(expected('0.1.17')) + '\n')
  for (const error of [
    run('throw Error(process.env.GH_TOKEN)'),
    run('return new Response(process.env.GH_TOKEN, { status: 401 })'),
    run('return new Response(process.env.GH_TOKEN)'),
    run('return Response.json([])', ['--tag', 'dsh-v1.0.0', '--tag', 'dsh-v2.0.0']),
  ]) {
    assert.equal(error.status, 1)
    assert.equal(error.stdout, '')
    assert.ok(error.stderr.trim())
  }
})
