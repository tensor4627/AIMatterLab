import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

const { setupName, updateFeed, verifyUpdateArtifacts, verifyUpdateConfig, writeDirectoryUpdateConfig } =
  await import(new URL('../tools/update-artifacts.mjs', import.meta.url).href)
const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'))
const { Platform } = builder('app-builder-lib')
const { buildBlockMap } = builder('app-builder-lib/out/targets/blockmap/blockmap')
const { createUpdateInfoTasks, writeUpdateInfoFiles } = builder('app-builder-lib/out/publish/updateInfoBuilder')
const version = '1.2.3'

// Exercise the installed builder's metadata writers with inert bytes only.
function fixture(t: TestContext, signed = false) {
  const out = mkdtempSync(join(tmpdir(), 'aimatterlab-updates-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  mkdirSync(join(out, 'resources'))
  const packager = {
    appInfo: { version, updaterCacheDirName: 'aimatterlab-full-updater' },
    config: { publish: [updateFeed(version)] },
    platform: Platform.WINDOWS, platformSpecificBuildOptions: {}, info: {},
    expandMacro: (value: string) => value, getResource: async () => null,
    isForceCodeSigningVerification: signed,
    signingManager: { value: { computedPublisherName: { value: ['Example Publisher'] } } },
  }
  return { out, packager }
}

test('Windows feed stays on the selected full release and requires a stable version', () => {
  assert.deepEqual(updateFeed(version), {
    provider: 'generic', channel: 'latest', useMultipleRangeRequest: false,
    url: 'https://github.com/tensor4627/AIMatterLab/releases/download/dsh-full-v1.2.3/',
  })
  for (const invalid of ['01.2.3', '1.2.3-beta', '1.2.3/other']) assert.throws(() => updateFeed(invalid))
  assert.equal(setupName(version, true), 'AIMatterLab-Full-1.2.3-win-x64-setup.exe')
  assert.equal(setupName(version, false), 'AIMatterLab-Full-1.2.3-win-x64-unsigned-setup.exe')
})

test('the embedded provider uses the NSIS cache and pins a publisher for signed builds', async t => {
  for (const signed of [false, true]) {
    const { out, packager } = fixture(t, signed)
    await writeDirectoryUpdateConfig({ packager, appOutDir: out, arch: 1 })
    verifyUpdateConfig(out, version, signed)
    assert.throws(() => verifyUpdateConfig(out, version, !signed), /publisher/)
    const file = join(out, 'resources/app-update.yml')
    writeFileSync(file, readFileSync(file, 'utf8').replace('aimatterlab-full-updater', 'aimatterlab-updater'))
    assert.throws(() => verifyUpdateConfig(out, version, signed), /cache mismatch/)
  }
})

test('builder metadata and blockmap cover the exact Windows installer bytes', async t => {
  const { out, packager } = fixture(t)
  const file = join(out, setupName(version))
  const blockmap = file + '.blockmap'
  writeFileSync(file, Buffer.alloc(90000, 83))
  const updateInfo = await buildBlockMap(file, 'gzip', blockmap)
  const tasks = await createUpdateInfoTasks({ file, packager, target: { outDir: out }, arch: 1, updateInfo }, packager.config.publish)
  await writeUpdateInfoFiles(tasks, { emitArtifactCreated: async () => {} })
  assert.ok(verifyUpdateArtifacts(out, version).blocks > 1)
  assert.throws(() => verifyUpdateArtifacts(out, version, true), /installer name/)
  const map = JSON.parse(gunzipSync(readFileSync(blockmap)).toString())
  map.files[0].checksums[0] = 'stale'
  writeFileSync(blockmap, gzipSync(JSON.stringify(map)))
  assert.throws(() => verifyUpdateArtifacts(out, version), /block mismatch/)
  writeFileSync(file, Buffer.alloc(90000, 84))
  assert.throws(() => verifyUpdateArtifacts(out, version), /SHA-512 mismatch/)
})
