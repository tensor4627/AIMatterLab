import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'

const { publishFull } = await import(new URL('../tools/publish-full.mjs', import.meta.url).href)
const version = '0.1.17'
const commit = 'c'.repeat(40)
const tag = 'dsh-full-v' + version
const plugin = 'dsh-v0.1.16'
const setup = 'AIMatterLab-Full-0.1.17-win-x64-unsigned-setup.exe'
const archive = 'AIMatterLab-Full-0.1.17-win-x64-unsigned.7z'
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function candidate(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aimatterlab-publish-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const exe = Buffer.from('inert installer fixture')
  for (const [name, data] of [[setup, exe], [archive, Buffer.from('archive fixture')]] as const) {
    writeFileSync(join(dir, name), data)
    writeFileSync(join(dir, name + '.sha256'), hash(data) + '  ' + name + '\n')
  }
  writeFileSync(join(dir, setup + '.blockmap'), gzipSync(JSON.stringify({
    version: '2', files: [{ name: 'file', offset: 0, sizes: [exe.length], checksums: ['A'.repeat(24)] }],
  })))
  const sha512 = createHash('sha512').update(exe).digest('base64')
  writeFileSync(join(dir, 'latest.yml'), [
    'version: ' + version, 'files:', '  - url: ' + setup, '    sha512: ' + sha512,
    '    size: ' + exe.length, 'path: ' + setup, 'sha512: ' + sha512,
    "releaseDate: '2026-12-12T00:00:00.000Z'", '',
  ].join('\n'))
  return { dir, version, commit, plugin, publish: true }
}

type Asset = { name: string, size: number, digest: string, state: string }
type Release = { id: number, draft: boolean, body: string, target_commitish: string, assets: Asset[] }

function mockGitHub() {
  let release: Release | undefined
  const state = {
    moved: '', interrupted: '', corrupt: '', annotated: false, moveAfterUpload: false,
    posted: [] as string[], uploads: [] as string[], calls: 0,
  }
  const api = {
    token: 'unit-test-only',
    async request(input: string, init: RequestInit) {
      state.calls++
      const url = new URL(input)
      assert.equal(init.redirect, 'error')
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer unit-test-only')
      assert.ok(url.pathname.startsWith('/repos/tensor4627/AIMatterLab/'))
      const route = url.pathname.slice('/repos/tensor4627/AIMatterLab'.length)
      const upload = route.endsWith('/assets')
      assert.equal(url.origin, upload ? 'https://uploads.github.com' : 'https://api.github.com')
      if (init.method !== 'GET') state.posted.push(init.method + ' ' + route)
      if (route.startsWith('/git/ref/')) {
        const ref = route.slice('/git/ref/'.length)
        const annotated = state.annotated && ref === 'tags/' + tag
        const sha = ref === state.moved ? 'e'.repeat(40) : annotated ? 'a'.repeat(40) : commit
        return Response.json({ ref: 'refs/' + ref, object: { type: annotated ? 'tag' : 'commit', sha } })
      }
      if (route === '/git/tags/' + 'a'.repeat(40)) return Response.json({ tag, object: { type: 'commit', sha: commit } })
      if (route === '/releases' && init.method === 'GET') {
        if (url.searchParams.get('page') === '1') return Response.json(Array(100).fill({ tag_name: 'v9.0.0' }))
        return Response.json(release ? [release] : [])
      }
      if (route === '/releases' && init.method === 'POST') {
        assert.ok(!release)
        const data = JSON.parse(String(init.body))
        assert.equal(data.draft, true)
        assert.equal(data.target_commitish, 'main')
        assert.equal(data.tag_name, tag)
        assert.ok(data.body.includes(plugin) && data.body.includes('未进行 Windows 代码签名'))
        assert.ok(data.body.includes('### 本版变化') && !data.body.includes('0.1.18 桌面版'))
        release = { ...data, assets: [], id: 44 }
        return Response.json(release)
      }
      assert.ok(release)
      if (upload) {
        assert.equal(route, '/releases/44/assets')
        assert.ok(release.draft && init.body instanceof Blob)
        const name = url.searchParams.get('name')!
        if (name === state.interrupted) return new Response('', { status: 502 })
        assert.ok(!release.assets.some(asset => asset.name === name))
        const data = Buffer.from(await init.body.arrayBuffer())
        const asset = { name, size: data.length, state: 'uploaded', digest: 'sha256:' + hash(data) }
        if (name === state.corrupt) asset.digest = 'sha256:' + '0'.repeat(64)
        release.assets.push(asset)
        state.uploads.push(name)
        if (state.moveAfterUpload) state.moved = 'heads/main'
        return Response.json(asset)
      }
      assert.equal(route, '/releases/44')
      if (init.method === 'PATCH') {
        assert.equal(release.assets.length, 6)
        assert.deepEqual(JSON.parse(String(init.body)), { draft: false, prerelease: false, make_latest: 'true', target_commitish: 'main' })
        release.draft = false
      } else assert.equal(init.method, 'GET')
      return Response.json(release)
    },
  }
  return { state, api, release: () => release }
}

test('offline inspection requires six matching assets without using credentials or network', async t => {
  const options = { ...candidate(t), publish: false }
  const { api, state } = mockGitHub()
  assert.equal((await publishFull(options, api)).status, 'validated')
  await assert.rejects(publishFull({ ...options, plugin: 'dsh-full-v0.1.17' }, api))
  writeFileSync(join(options.dir, setup), 'changed')
  await assert.rejects(publishFull(options, api), /Invalid checksum/)
  writeFileSync(join(options.dir, 'other.exe'), 'unrelated')
  await assert.rejects(publishFull(options, api), /exactly six/)
  assert.equal(state.calls, 0)
})

test('draft resumes after interruption and identical published assets cause no further writes', async t => {
  const options = candidate(t)
  const { state, api, release } = mockGitHub()
  state.annotated = true
  state.interrupted = archive
  await assert.rejects(publishFull(options, api), /HTTP 502/)
  assert.ok(release()?.draft)
  assert.equal(state.uploads.length, 3)
  state.interrupted = ''
  assert.equal((await publishFull(options, api)).status, 'published')
  assert.equal(release()?.draft, false)
  assert.equal(state.uploads.length, 6)
  assert.equal(state.uploads.at(-1), 'latest.yml')
  const writes = state.posted.length
  assert.equal((await publishFull(options, api)).status, 'already published')
  release()!.assets[0].size++
  await assert.rejects(publishFull(options, api), /Unexpected GitHub asset/)
  assert.equal(state.posted.length, writes)
})

test('a mismatched GitHub digest leaves a draft and cannot be overwritten on retry', async t => {
  const { state, api, release } = mockGitHub()
  const options = candidate(t)
  state.corrupt = setup
  await assert.rejects(publishFull(options, api), /Unexpected GitHub asset/)
  assert.ok(release()?.draft)
  await assert.rejects(publishFull(options, api), /Unexpected GitHub asset/)
  assert.equal(state.uploads.length, 1)
})

test('both branches and the release tag are checked before upload and again before publication', async t => {
  const options = candidate(t)
  for (const ref of ['heads/main', 'heads/dsh-full', 'tags/' + tag]) {
    const { state, api } = mockGitHub()
    state.moved = ref
    await assert.rejects(publishFull(options, api), /Unexpected release ref/)
    assert.deepEqual(state.posted, [])
  }
  const { state, api, release } = mockGitHub()
  state.moveAfterUpload = true
  await assert.rejects(publishFull(options, api), /Unexpected release ref/)
  assert.equal(state.uploads.length, 6)
  assert.equal(release()?.draft, true)
})

test('untrusted feed URLs and a blockmap covering another size fail before any GitHub call', async t => {
  const options = candidate(t)
  const { state, api } = mockGitHub()
  const feed = join(options.dir, 'latest.yml')
  const data = readFileSync(feed, 'utf8')
  writeFileSync(feed, data.replace('url: ', 'url: https://example.invalid/'))
  await assert.rejects(publishFull(options, api), /Unexpected latest.yml/)
  writeFileSync(feed, data.replaceAll('\n', '\r\n'))
  writeFileSync(join(options.dir, setup + '.blockmap'), gzipSync(JSON.stringify({
    version: '2', files: [{ name: 'file', offset: 0, sizes: [1], checksums: ['A'.repeat(24)] }],
  })))
  await assert.rejects(publishFull(options, api), /Invalid installer blockmap/)
  assert.equal(state.calls, 0)
})

test('a new plugin source must not resume a draft for another candidate', async t => {
  const options = candidate(t)
  const { state, api } = mockGitHub()
  state.interrupted = setup
  await assert.rejects(publishFull(options, api), /HTTP 502/)
  state.interrupted = ''
  await assert.rejects(publishFull({ ...options, plugin: 'dsh-v0.1.18' }, api), /different release content/)
  assert.deepEqual(state.posted, ['POST /releases', 'POST /releases/44/assets'])
})
