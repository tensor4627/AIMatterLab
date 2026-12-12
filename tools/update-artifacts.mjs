import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'))
const dependencies = createRequire(builder.resolve('app-builder-lib'))
const yaml = dependencies('js-yaml')
const { blake2b } = dependencies('@noble/hashes/blake2.js')

// NSIS copies the running installer to %LOCALAPPDATA%/<updaterCacheDirName>/installer.exe.
// Keep this identical to electron-builder's appInfo, derived from the staged app name.
const cache = 'aimatterlab-full-updater'

export function updateFeed(version) {
  assert.match(version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/, 'Expected a stable Windows release version')
  // The desktop selects a newer dsh-full-v* tag before checking its latest.yml.
  // Never use the repository-wide latest release, which belongs to another product.
  const url = 'https://github.com/tensor4627/AIMatterLab/releases/download/dsh-full-v' + version + '/'
  return { provider: 'generic', url, channel: 'latest', useMultipleRangeRequest: false }
}

export function setupName(version, signed = false) {
  return 'AIMatterLab-Full-' + version + '-win-x64' + (signed ? '' : '-unsigned') + '-setup.exe'
}

// PublishManager only embeds the Windows configuration for NSIS targets.
// Ask the same builder helper for the signed publisher and cache on directory builds.
export async function writeDirectoryUpdateConfig({ packager, arch, appOutDir }) {
  const { getAppUpdatePublishConfiguration } = builder('app-builder-lib/out/publish/PublishManager')
  const config = await getAppUpdatePublishConfiguration(packager, null, arch, false)
  assert.ok(config, 'Missing desktop update feed')
  writeFileSync(join(appOutDir, 'resources', 'app-update.yml'), yaml.dump(config))
}

function read(file) {
  assert.ok(lstatSync(file).isFile(), 'Expected regular update file: ' + file)
  return readFileSync(file)
}

function metadata(file) {
  return yaml.load(read(file).toString('utf8'), { schema: yaml.JSON_SCHEMA })
}

export function verifyUpdateConfig(app, version, signed = false) {
  const config = metadata(join(app, 'resources', 'app-update.yml'))
  for (const [key, value] of Object.entries(updateFeed(version))) assert.equal(config[key], value, key)
  assert.equal(config.updaterCacheDirName, cache, 'NSIS update cache mismatch')
  if (signed) {
    const names = [config.publisherName].flat()
    assert.ok(names.length && names.every(name => typeof name === 'string' && name.trim()), 'Missing signed publisher')
  } else assert.equal(config.publisherName, undefined, 'Unsigned build unexpectedly pins a publisher')
}

export function verifyUpdateArtifacts(out, version, signed = false) {
  const info = metadata(join(out, 'latest.yml'))
  assert.equal(info.version, version, 'Unexpected update version')
  const name = setupName(version, signed)
  assert.equal(info.path, name, 'Unexpected installer name')
  const data = read(join(out, name))
  const sha512 = createHash('sha512').update(data).digest('base64')
  assert.equal(info.sha512, sha512, 'Installer SHA-512 mismatch')
  assert.deepEqual(info.files, [{ url: name, sha512, size: data.length }], 'Invalid update payload')
  assert.ok(Number.isFinite(Date.parse(info.releaseDate)), 'Invalid release date')

  // Verify each block, so a stale blockmap of the same total size cannot pass.
  const map = JSON.parse(gunzipSync(read(join(out, name + '.blockmap')), { maxOutputLength: 32 * 1024 * 1024 }))
  assert.equal(map.version, '2')
  assert.equal(map.files.length, 1)
  const [{ offset, name: member, sizes, checksums }] = map.files
  assert.ok(member === 'file' && offset === 0 && sizes.length && sizes.length === checksums.length, 'Invalid NSIS blockmap')
  let pos = 0
  for (const [i, size] of sizes.entries()) {
    assert.ok(Number.isSafeInteger(size) && size > 0 && pos + size <= data.length, 'Invalid block length')
    const digest = Buffer.from(blake2b(data.subarray(pos, pos + size), { dkLen: 18 })).toString('base64')
    assert.equal(digest, checksums[i], 'Installer block mismatch at ' + pos)
    pos += size
  }
  assert.equal(pos, data.length, 'Incomplete installer blockmap')
  return { version, installer: name, sha512, blocks: sizes.length }
}
