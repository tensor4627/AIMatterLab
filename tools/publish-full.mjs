// Run this trusted script in a fresh release job. Never import candidate code,
// install packages or execute any of the transferred Windows artifacts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, openAsBlob, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'

const repo = 'tensor4627/AIMatterLab'
const github = 'https://github.com/' + repo
const stable = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/
const sha = /^[0-9a-f]{40}$/

async function inspect(file, name, installer) {
  const stat = lstatSync(file)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0, 'Expected a nonempty regular file: ' + name)
  if (!/\.(exe|7z)$/.test(name)) assert.ok(stat.size <= 16 * 1024 * 1024, 'Oversize metadata')
  const hash = createHash('sha256')
  const extra = installer && createHash('sha512')
  for await (const bytes of createReadStream(file)) {
    hash.update(bytes)
    if (extra) extra.update(bytes)
  }
  return { file, name, size: stat.size, digest: 'sha256:' + hash.digest('hex'), sha512: extra && extra.digest('base64') }
}

// Match the exact electron-builder Windows feed shape, without a YAML runtime.
// The isolated build job already verifies every block checksum and the NSIS payload.
function checkFeed(path, setup) {
  const lines = readFileSync(path, 'utf8').trimEnd().split(/\r?\n/)
  const date = lines.pop()
  assert.deepEqual(lines, [
    'version: ' + setup.version, 'files:', '  - url: ' + setup.name, '    sha512: ' + setup.sha512,
    '    size: ' + setup.size, 'path: ' + setup.name, 'sha512: ' + setup.sha512,
  ], 'Unexpected latest.yml contents')
  const timestamp = /^releaseDate: (['"]?)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\1$/.exec(date)
  assert.ok(timestamp && Number.isFinite(Date.parse(timestamp[2])), 'Invalid release date')
}

export async function inspectCandidate({ dir, version, commit, plugin }) {
  assert.ok(dir && stable.test(version) && sha.test(commit), 'Expected --dir, stable --version and a full --commit SHA')
  assert.ok(plugin?.startsWith('dsh-v') && stable.test(plugin.slice(5)), 'Expected --plugin dsh-vX.Y.Z')
  const folder = resolve(dir)
  assert.ok(lstatSync(folder).isDirectory(), 'Expected a regular artifact directory')
  const base = 'AIMatterLab-Full-' + version + '-win-x64-unsigned'
  const exe = base + '-setup.exe'
  const archive = base + '.7z'
  const names = [exe, exe + '.blockmap', exe + '.sha256', archive, archive + '.sha256', 'latest.yml']
  assert.deepEqual(readdirSync(folder).sort(), names.toSorted(), 'Expected exactly six Full release files')
  const files = []
  for (const name of names) files.push(await inspect(join(folder, name), name, name === exe))
  for (const asset of [files[0], files[3]]) {
    const receipt = readFileSync(asset.file + '.sha256', 'utf8').trimEnd()
    assert.equal(receipt, asset.digest.slice(7) + '  ' + asset.name, 'Invalid checksum for ' + asset.name)
  }
  checkFeed(files[5].file, { ...files[0], version })
  const map = JSON.parse(gunzipSync(readFileSync(files[1].file), { maxOutputLength: 32 * 1024 * 1024 }))
  const block = map.files?.[0]
  assert.ok(map.version === '2' && map.files.length === 1 && block.name === 'file' && block.offset === 0 &&
    Array.isArray(block.sizes) && block.sizes.length === block.checksums.length &&
    block.sizes.every(size => Number.isSafeInteger(size) && size > 0) &&
    block.sizes.reduce((total, size) => total + size, 0) === files[0].size, 'Invalid installer blockmap')
  const tag = 'dsh-full-v' + version
  const stamp = createHash('sha256').update(JSON.stringify([commit, plugin, files.map(f => f.digest)])).digest('hex')
  // Only include the matching desktop notes from the trusted base checkout.
  // A plugin release can share a number with a different Full release.
  const notes = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n').split(/^## /m).find(entry => entry.startsWith(version + ' 桌面版 '))
    ?.split('\n').slice(1).join('\n').trim()
  const body = [
    'AIMatterLab Full ' + version + ' · Windows x64',
    '科学计算插件来源为 [' + plugin + '](' + github + '/tree/' + plugin + ')，已集成到桌面程序中。',
    ...(notes ? ['### 本版变化', notes, '### 下载和更新'] : []),
    '**本版未进行 Windows 代码签名。** 下载后可在 PowerShell 中使用 ' +
      '`Get-FileHash -Algorithm SHA256 -LiteralPath <文件路径>`，核对同名 `.sha256` 文件中的摘要。',
    '首次安装或从 0.1.16 升级，请手动下载并运行 `' + exe + '`。' +
      '已安装 0.1.17 或更高版本的用户可在「设置 → 通用设置」检查更新，保存工作后确认安装。',
    '免安装版请下载 `' + archive + '`，退出旧应用后解压到新目录。免安装版需要手动更新。',
    '[快速开始](' + github + '/blob/' + tag + '/docs/QUICKSTART.md) · ' +
      '[更新与校验说明](' + github + '/blob/' + tag + '/docs/DESKTOP-UPDATES.md)',
    '<!-- full-release ' + stamp + ' -->',
  ].join('\n\n')
  return { version, commit, plugin, tag, files, body }
}

function githubClient(token, request) {
  assert.ok(token, 'GH_TOKEN is required for --publish')
  return async (path, json, upload) => {
    const method = upload ? 'POST' : json ? (path === '/releases' ? 'POST' : 'PATCH') : 'GET'
    const host = upload ? 'https://uploads.github.com' : 'https://api.github.com'
    const headers = {
      Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token,
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'AIMatterLab-Full-release',
    }
    if (upload || json) headers['Content-Type'] = upload ? 'application/octet-stream' : 'application/json'
    const response = await request(host + '/repos/' + repo + path, {
      method, headers, redirect: 'error', signal: AbortSignal.timeout(900000),
      body: upload ? await openAsBlob(upload.file) : json ? JSON.stringify(json) : undefined,
    })
    assert.ok(response.ok, 'GitHub ' + method + ' ' + path + ' failed with HTTP ' + response.status)
    return response.json()
  }
}

async function verifyRefs(api, { tag, commit }) {
  for (const ref of ['heads/main', 'heads/dsh-full', 'tags/' + tag]) {
    const result = await api('/git/ref/' + ref)
    assert.equal(result.ref, 'refs/' + ref)
    let object = result.object
    if (ref.startsWith('tags/') && object.type === 'tag') {
      assert.match(object.sha, sha)
      const annotated = await api('/git/tags/' + object.sha)
      assert.equal(annotated.tag, tag)
      object = annotated.object
    }
    assert.ok(object.type === 'commit' && object.sha === commit, 'Unexpected release ref: ' + ref)
  }
}

// The public tag endpoint omits unpublished drafts. A write token can see
// them in the paginated release listing, including interrupted uploads.
async function findRelease(api, tag) {
  let found
  for (let page = 1; ; page++) {
    const rows = await api('/releases?per_page=100&page=' + page)
    assert.ok(Array.isArray(rows), 'Invalid GitHub release list')
    for (const row of rows) {
      if (row.tag_name !== tag) continue
      assert.ok(!found, 'Multiple releases for ' + tag)
      found = row
    }
    if (rows.length < 100) return found
  }
}

function verifyAsset(remote, expected) {
  assert.ok(expected && remote.name === expected.name && remote.state === 'uploaded' &&
    remote.size === expected.size && remote.digest === expected.digest, 'Unexpected GitHub asset: ' + remote.name)
}

function verifyRelease(release, candidate, complete) {
  assert.ok(Number.isSafeInteger(release.id) && release.id > 0 && release.tag_name === candidate.tag &&
    typeof release.draft === 'boolean' && release.prerelease === false, 'Unexpected GitHub release')
  if (release.draft) {
    assert.equal(release.target_commitish, 'main', 'Draft targets another branch')
    assert.equal(release.body?.trim().replaceAll('\r\n', '\n'), candidate.body, 'Draft has different release content')
  }
  const pending = new Map(candidate.files.map(f => [f.name, f]))
  for (const remote of release.assets) {
    verifyAsset(remote, pending.get(remote.name))
    pending.delete(remote.name)
  }
  if (complete || !release.draft) assert.equal(pending.size, 0, 'Incomplete release')
  return pending
}

export async function publishFull(options, { request = fetch, token } = {}) {
  const candidate = await inspectCandidate(options)
  const { tag, body, version } = candidate
  if (!options.publish) return { tag, status: 'validated', files: candidate.files.length }
  const api = githubClient(token ?? process.env.GH_TOKEN, request)
  await verifyRefs(api, candidate)
  const fields = { tag_name: tag, target_commitish: 'main', name: 'AIMatterLab Full ' + version, body, prerelease: false }
  const release = await findRelease(api, tag) ?? await api('/releases', { ...fields, draft: true })
  const pending = verifyRelease(release, candidate, false)
  if (!release.draft) return { tag, status: 'already published' }
  const path = '/releases/' + release.id
  for (const asset of pending.values()) {
    const result = await api(path + '/assets?name=' + encodeURIComponent(asset.name), null, asset)
    verifyAsset(result, asset)
  }
  const ready = await api(path)
  assert.ok(ready.id === release.id && ready.draft, 'Draft changed during upload')
  verifyRelease(ready, candidate, true)
  await verifyRefs(api, candidate)
  const published = await api(path, { draft: false, prerelease: false, make_latest: 'true', target_commitish: 'main' })
  assert.ok(published.id === release.id && !published.draft, 'Release remains in draft')
  verifyRelease(published, candidate, true)
  return { tag, status: 'published', url: github + '/releases/tag/' + tag }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    dir: { type: 'string' }, version: { type: 'string' }, commit: { type: 'string' },
    plugin: { type: 'string' }, publish: { type: 'boolean' },
  } })
  console.log(await publishFull(values))
}
