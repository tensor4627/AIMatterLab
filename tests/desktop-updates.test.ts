import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { createUpdates, nextDelay } = require('../desktop/updates.cjs')
const { selectRelease, selectFeed, validateInfo, verifyInstaller, discover } = require('../desktop/update-feed.cjs')
const repository = 'https://github.com/tensor4627/AIMatterLab/releases'
const currentVersion = '0.1.9'
const version = '0.1.10'
const name = 'AIMatterLab-Full-' + version + '-win-x64-unsigned-setup.exe'
const data = Buffer.from('test installer')
const size = data.length
const sha256 = createHash('sha256').update(data).digest('hex')
const sha512 = createHash('sha512').update(data).digest('base64')
const file = { url: name, size, sha512 }
const release = {
  tag_name: 'dsh-full-v' + version, draft: false, prerelease: false,
  html_url: 'https://example.invalid', assets: [
    { name, size, digest: 'sha256:' + sha256, state: 'uploaded' },
    { name: 'latest.yml', state: 'uploaded' },
  ],
}
const info = { version, path: name, files: [file], sha512 }
const metadata = { isUpdateAvailable: true, cancellationToken: {}, updateInfo: info }
const candidate = selectRelease([release], currentVersion)

test('Full checks only stable, newer Full releases, across pages and numeric version boundaries', async () => {
  const rows = ['v8.0.0', 'dsh-v9.0.0', 'dsh-full-v1.0.0-rc.0', 'dsh-full-v01.0.1',
    'dsh-full-v0.1.8', 'dsh-full-v0.1.9'].map(tag_name => ({ ...release, tag_name }))
  rows.push({ ...release, draft: true }, { ...release, prerelease: true })
  assert.equal(selectRelease(rows, currentVersion), null)
  assert.equal(selectRelease([release], version), null)
  let page = 0
  const result = await discover(async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://api.github.com/repos/tensor4627/AIMatterLab/releases?per_page=100&page=' + ++page)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    return { ok: true, json: async () => page === 1 ? Array(100).fill(rows[0]) : [release, ...rows] }
  }, currentVersion)
  assert.equal(page, 2)
  assert.deepEqual(result, { name, size, version, signed: false, sha256, releaseUrl: repository + '/tag/' + release.tag_name })
  await assert.rejects(discover(async () => ({ ok: false, status: 403 }), currentVersion))
  assert.throws(() => selectFeed({}, '../main'))
})

test('Reject incomplete, foreign, ambiguous or mismatched update metadata and unsigned downgrades', () => {
  assert.throws(() => selectRelease([release], currentVersion, true))
  for (const assets of [release.assets.slice(0, 1), release.assets.slice(1),
    [{ ...release.assets[0], digest: '' }, release.assets[1]]]) {
    assert.throws(() => selectRelease([{ ...release, assets }], currentVersion))
  }
  assert.equal(validateInfo(metadata, candidate), sha512)
  for (const fields of [{ version: '0.1.11' }, { packages: {} }, { path: 'other.exe' }, { files: [file, file] },
    { sha512: 'bad' }, ...[{ url: '../' + name }, { url: 'https://example.invalid/' + name }, { size: size + 1 },
      { sha512: 'bad' }, { isAdminRightsRequired: true }].map(change => ({ files: [{ ...file, ...change }] }))]) {
    assert.throws(() => validateInfo({ ...metadata, updateInfo: { ...info, ...fields } }, candidate))
  }
  assert.throws(() => validateInfo({ ...metadata, isUpdateAvailable: false }, candidate))
})

function harness(options = {}) {
  let checks = 0
  const steps: unknown[] = []
  const token = { cancelled: false, cancel() { this.cancelled = true } }
  const updater = Object.assign(new EventEmitter(), {
    setFeedURL(feed: { url: string, useMultipleRangeRequest: boolean }) {
      assert.equal(feed.url, repository + '/download/' + release.tag_name + '/')
      assert.equal(feed.useMultipleRangeRequest, false)
    },
    async checkForUpdates() { checks++; return { ...metadata, cancellationToken: token } },
    async downloadUpdate(active: unknown) {
      assert.equal(active, token)
      steps.push('download')
      return [name]
    },
    quitAndInstall(...args: boolean[]) { steps.push(args) },
    autoDownload: true, autoInstallOnAppQuit: true, disableDifferentialDownload: true,
  })
  const service = createUpdates({ currentVersion, updater, manualOnly: false, automatic: false, notify() {},
    lookup: async () => ({ ...candidate }), confirm: async () => true,
    prepare: async () => { steps.push('prepare') }, verify: async () => { steps.push('verify') },
    openRelease: async (url: string) => { steps.push(url) }, ...options })
  return { service, updater, token, steps, checks: () => checks }
}

test('Checks coalesce, bind actions to the version and wait for explicit download and install approval', async () => {
  let approved = false
  const { service, updater, steps, checks } = harness({ confirm: async () => approved })
  assert.equal(updater.autoDownload || updater.autoInstallOnAppQuit || updater.disableDifferentialDownload, false)
  assert.equal((await service.check(false)).phase, 'idle')
  await Promise.all([service.check(), service.check()])
  assert.equal(checks(), 1)
  assert.equal((await service.download('9.9.9')).phase, 'available')
  assert.deepEqual(steps, [])
  await Promise.all([service.download(version), service.download(version), service.check()])
  assert.equal(service.getState().phase, 'downloaded')
  assert.equal((await service.install(version)).phase, 'downloaded')
  assert.deepEqual(steps, ['download', 'verify'])
  approved = true
  await service.install('1.0.0')
  await Promise.all([service.install(version), service.install(version)])
  assert.deepEqual(steps, ['download', 'verify', 'verify', 'prepare', [true, true]])
  updater.emit('error', Error('installation failed'))
  assert.equal(service.getState().phase, 'error')
  service.dispose()
})

test('User cancellation discards the transfer and never installs a late result', async () => {
  const { service, updater, token, steps } = harness()
  await service.check()
  const result = service.download(version)
  updater.emit('download-progress', { percent: 41, transferred: 41, total: 100 })
  assert.equal(service.getState().percent, 41)
  service.cancel()
  assert.equal(token.cancelled, true)
  assert.equal((await result).phase, 'idle')
  await service.install(version)
  assert.deepEqual(steps, ['download'])
  service.dispose()
})

test('Installer cache is checked again after consent, including publisher and both checksums', async t => {
  const home = mkdtempSync(join(tmpdir(), 'aml-updater-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, name)
  writeFileSync(path, data)
  const signed = { ...candidate, sha512, signed: true }
  const adapter = { installerPath: path, verifySignature: async () => null }
  await verifyInstaller(adapter, signed, path)
  await assert.rejects(verifyInstaller({ ...adapter, verifySignature: async () => 'not trusted' }, signed, path))
  await assert.rejects(verifyInstaller(adapter, { ...signed, sha512: '' }, path))
  await assert.rejects(verifyInstaller(adapter, { ...signed, sha256: '' }, path))
  const { service, steps } = harness({
    verify: () => verifyInstaller(adapter, signed, path),
    confirm: async () => { writeFileSync(path, Buffer.alloc(size)); return true },
  })
  await service.check()
  assert.equal((await service.download(version)).phase, 'downloaded')
  assert.equal((await service.install(version)).phase, 'error')
  assert.deepEqual(steps, ['download'])
  service.dispose()
})

test('Portable builds only open the selected tag and never invoke the installer', async () => {
  const { service, checks, steps } = harness({ manualOnly: true, updater: undefined })
  await service.check()
  await service.download(version)
  await service.install(version)
  assert.equal(checks(), 0)
  assert.deepEqual(steps, [candidate.releaseUrl])
  service.dispose()
})

test('Startup, focus, backoff, manual retries and disposal respect the DSH check schedule', async () => {
  assert.equal(nextDelay(0, () => 0), 480000)
  assert.equal(nextDelay(0, () => 1), 720000)
  assert.equal(nextDelay(1, () => 0), 960000)
  assert.equal(nextDelay(3, () => 1), 3600000)
  let time = 0, calls = 0
  const { service } = harness({ automatic: true, now: () => time,
    lookup: async () => { if (++calls === 1) throw Error('offline'); return null } })
  assert.equal((await service.check(false)).phase, 'error')
  time = 800000
  await service.check(false)
  assert.equal(calls, 1)
  assert.equal((await service.check()).phase, 'unavailable')
  await service.check(false)
  assert.equal(calls, 2)
  time += 730000
  await service.check(false)
  assert.equal(calls, 3)
  service.dispose()
  await service.check()
  assert.equal(calls, 3)
})
