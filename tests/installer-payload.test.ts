import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { crc32 } from 'node:zlib'

const { checkArchive, embeddedArchive, installerMembers } = await import(new URL('../tools/verify-installer.mjs', import.meta.url).href)

// In-memory 7z signature header and empty header, inside an NSIS record.
// The parser must validate the inner CRC even when the outer CRC is valid.
function archive() {
  const bytes = Buffer.alloc(34)
  Buffer.from('377abcaf271c0004', 'hex').copy(bytes)
  bytes[32] = 1
  bytes.writeBigUInt64LE(2n, 20)
  bytes.writeUInt32LE(crc32(bytes.subarray(32)), 28)
  bytes.writeUInt32LE(crc32(bytes.subarray(12, 32)), 8)
  return bytes
}

function installer(...blocks: Buffer[]) {
  const body = Buffer.concat(blocks.map(bytes => {
    const length = Buffer.alloc(4)
    length.writeUInt32LE(bytes.length)
    return Buffer.concat([length, bytes])
  }))
  const bytes = Buffer.alloc(512 + 28 + body.length + 4)
  bytes.write('MZ')
  Buffer.from('efbeadde4e756c6c736f6674496e7374', 'hex').copy(bytes, 516)
  bytes.writeUInt32LE(bytes.length - 512, 512 + 24)
  body.copy(bytes, 512 + 28)
  bytes.writeUInt32LE(crc32(bytes.subarray(512, -4)), bytes.length - 4)
  return bytes
}

test('installer requires exactly one embedded 7z payload within NSIS records', () => {
  const zip = archive()
  const data = installer(Buffer.from('header'), zip, Buffer.from('other record'))
  assert.deepEqual(embeddedArchive(data), zip)
  assert.throws(() => embeddedArchive(installer(zip, zip)), /Expected one embedded/)
  assert.throws(() => embeddedArchive(installer(Buffer.concat([Buffer.of(0), zip]))), /Expected one embedded/)
  assert.throws(() => embeddedArchive(Buffer.concat([data, zip])), /Unexpected data after NSIS/)
  assert.throws(() => embeddedArchive(data.subarray(0, -1)), /Truncated NSIS/)
})

test('installer and 7z checksums independently reject corrupt or extended members', () => {
  const bytes = installer(archive())
  bytes[bytes.length - 5] ^= 1
  assert.throws(() => embeddedArchive(bytes), /NSIS checksum mismatch/)
  const zip = archive()
  zip[33] ^= 1
  assert.throws(() => embeddedArchive(installer(zip)), /Bad 7z next header/)
  zip[8] ^= 1
  assert.throws(() => embeddedArchive(installer(zip)), /Bad 7z start header/)
  assert.throws(() => embeddedArchive(installer(archive().subarray(0, 12))), /Truncated 7z header/)
  assert.throws(() => embeddedArchive(installer(Buffer.concat([archive(), Buffer.of(0)]))), /Inconsistent 7z length/)
})

test('installer compares the receipt, privacy defaults and upload settings UI against the unpacked files', () => {
  assert.equal(new Set(installerMembers).size, installerMembers.length)
  for (const entry of ['runtime.json', 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml',
    'node_modules/@deepseek-ai/dsh-client-ui-settings-session-log/lib/client.js']) {
    assert.ok(installerMembers.includes('resources/runtime/' + entry), entry)
  }
})


test('standalone archive reuses the verified NSIS payload and detects stale copies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aimatterlab-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'AIMatterLab-Full-0.1.16-win-x64-unsigned-setup.exe')
  const payload = embeddedArchive(installer(archive()))
  assert.deepEqual(checkArchive(path, payload, false), {})
  const result = checkArchive(path, payload, true)
  assert.equal(result.archive, 'AIMatterLab-Full-0.1.16-win-x64-unsigned.7z')
  assert.deepEqual(checkArchive(path, payload, false), result)
  const file = join(dir, result.archive)
  writeFileSync(file + '.sha256', 'wrong')
  assert.throws(() => checkArchive(path, payload, false), /Archive checksum mismatch/)
  writeFileSync(file, 'damaged')
  assert.throws(() => checkArchive(path, payload, false), /Standalone archive differs/)
  assert.throws(() => checkArchive(file, payload, true), /Expected a named setup/)
})
