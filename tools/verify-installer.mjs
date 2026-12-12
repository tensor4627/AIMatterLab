// Verify the installer payload without executing its installer or uninstaller.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { crc32 } from 'node:zlib'
import { inventory, requiredDigests } from './verify-package.mjs'

const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('electron-builder'))
const { getPath7za } = builder('app-builder-lib/out/toolsets/7zip')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Reuse the package verifier's fixed allowlist. Paths in runtime.json and
// in the installer itself must never determine where 7za extracts files.
export const installerMembers = Object.freeze([
  'AIMatterLab Full.exe', 'resources/app.asar',
  'resources/runtime/runtime.json', 'resources/runtime/THIRD_PARTY_NOTICES.txt',
  'resources/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
  ...requiredDigests.map(key => 'resources/runtime/' + key),
])

// electron-builder's extractAppPackage.nsh embeds the x64 archive with
// SetCompress off. Read the actual NSIS length-prefixed data blocks. A
// signature search alone would also accept an unrelated appended archive.
export function embeddedArchive(data) {
  assert.equal(data.toString('ascii', 0, 2), 'MZ')
  const start = data.indexOf(Buffer.from('efbeadde4e756c6c736f6674496e7374', 'hex')) - 4
  assert.ok(start >= 512 && start + 28 <= data.length, 'Missing NSIS header')
  const end = start + data.readUInt32LE(start + 24) - 4 // final NSIS CRC
  assert.ok(end <= data.length - 4 && end > start + 28, 'Truncated NSIS payload')
  assert.equal(data.readUInt32LE(end), crc32(data.subarray(512, end)), 'NSIS checksum mismatch')
  // Authenticode may append an aligned certificate table after the NSIS
  // payload. Check only its placement here. Signature trust is a separate gate.
  const payloadEnd = end + 4
  if (data.length > payloadEnd) {
    const pe = data.readUInt32LE(60)
    const optional = pe + 24
    assert.ok(optional + 152 <= 512 && data.readUInt32LE(pe) === 0x4550, 'Unexpected data after NSIS payload')
    const directory = optional + (data.readUInt16LE(optional) === 0x20b ? 112 : 96) + 4 * 8
    const cert = data.readUInt32LE(directory)
    const size = data.readUInt32LE(directory + 4)
    assert.ok(cert === Math.ceil(payloadEnd / 8) * 8 && cert + size === data.length &&
      size >= 8 && data.subarray(payloadEnd, cert).every(byte => byte === 0), 'Unexpected data after NSIS payload')
  }
  const magic = Buffer.from('377abcaf271c', 'hex')
  const matches = []
  let pos = start + 28
  while (pos < end) {
    assert.ok(pos + 4 <= end, 'Truncated NSIS record')
    const size = data.readUInt32LE(pos)
    const offset = pos + 4
    pos = offset + (size & 0x7fffffff)
    assert.ok(pos <= end, 'Truncated NSIS record')
    if (size >= 0x80000000 || !data.subarray(offset, offset + 6).equals(magic)) continue
    assert.ok(size >= 32, 'Truncated 7z header')
    const bytes = data.subarray(offset, pos)
    assert.equal(bytes.readUInt32LE(8), crc32(bytes.subarray(12, 32)), 'Bad 7z start header')
    const next = 32n + bytes.readBigUInt64LE(12)
    assert.equal(next + bytes.readBigUInt64LE(20), BigInt(size), 'Inconsistent 7z length')
    assert.equal(bytes.readUInt32LE(28), crc32(bytes.subarray(Number(next))), 'Bad 7z next header')
    matches.push(bytes)
  }
  assert.equal(matches.length, 1, 'Expected one embedded Windows x64 archive')
  return matches[0]
}

// A relocatable copy of the verified installer payload. The application
// still stores its profile in AppData, independently of the extraction path.
export function checkArchive(exe, payload, emit) {
  const name = basename(exe).replace(/-setup\.exe$/i, '.7z')
  assert.ok(name.endsWith('.7z') && name !== basename(exe), 'Expected a named setup.exe')
  const file = join(dirname(exe), name)
  const sidecar = file + '.sha256'
  const digest = hash(payload)
  if (emit) {
    for (const output of [file, sidecar]) {
      const stat = lstatSync(output, { throwIfNoEntry: false })
      if (stat) assert.ok(stat.isFile() && stat.nlink === 1, 'Linked archive output: ' + output)
    }
    const staging = mkdtempSync(join(dirname(exe), '.archive-'))
    try {
      writeFileSync(join(staging, 'app.7z'), payload, { flag: 'wx' })
      writeFileSync(join(staging, 'app.sha256'), digest + '  ' + name + '\n', { flag: 'wx' })
      renameSync(join(staging, 'app.7z'), file)
      renameSync(join(staging, 'app.sha256'), sidecar)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  } else if (!existsSync(file) && !existsSync(sidecar)) return {}
  assert.equal(hash(readFileSync(file)), digest, 'Standalone archive differs from installer')
  assert.equal(readFileSync(sidecar, 'utf8').trimEnd(), digest + '  ' + name, 'Archive checksum mismatch')
  return { archive: name, archiveSha256: digest }
}

export async function verifyInstaller(input, { emitArchive = false, testApplication } = {}) {
  const exe = resolve(input)
  const reference = join(dirname(exe), 'win-unpacked')
  for (const file of [exe, exe + '.sha256']) assert.ok(lstatSync(file).isFile(), 'Expected regular file: ' + file)
  const data = readFileSync(exe)
  const sha256 = hash(data)
  assert.equal(readFileSync(exe + '.sha256', 'utf8').trimEnd(), sha256 + '  ' + basename(exe), 'Installer checksum mismatch')
  const payload = embeddedArchive(data)
  const original = inventory(reference)
  const seven = await getPath7za()
  const base = realpathSync(tmpdir())
  const work = mkdtempSync(join(base, 'aimatterlab-installer-'))
  const archive = join(work, 'app-64.7z')
  const run = (...args) => execFileSync(seven, [...args, '-sccUTF-8'], {
    cwd: work, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  })
  try {
    writeFileSync(archive, payload, { flag: 'wx' })
    const catalog = run('l', '-ba', '-slt', archive)
    const files = new Set()
    for (const entry of catalog.trim().split(/\r?\n\r?\n/)) {
      const name = /^Path = (.+)$/m.exec(entry)?.[1]?.replaceAll('\\', '/')
      assert.ok(name && name.split('/').every(part => part && !/[:*?"<>|\x00-\x1f]|[. ]$/.test(part)), 'Unsafe archive path: ' + name)
      assert.doesNotMatch(entry, /^(?:Symbolic Link|Hard Link|Reparse Point) = .+/m)
      if (/^Attributes = D/m.test(entry)) continue
      assert.ok(original.has(name) && !files.has(name), 'Unexpected installer member: ' + name)
      files.add(name)
    }
    assert.equal(files.size, original.size, 'Installer omits unpacked files')
    run('t', archive)
    // Only extract after validating all names and checking for links.
    // Launch tests from outside the repository, with a realistic install path.
    const app = join(work, '独立应用 AIMatterLab')
    const members = testApplication ? [...original] : installerMembers
    const list = join(work, 'members.txt')
    writeFileSync(list, members.join('\n') + '\n', { flag: 'wx' })
    run('x', '-y', '-spd', '-scsUTF-8', '-o' + app, archive, '@' + list)
    const extracted = inventory(app)
    assert.equal(extracted.size, members.length, 'Unexpected extraction size')
    for (const key of members) {
      assert.ok(files.has(key) && extracted.has(key), 'Missing extracted file: ' + key)
      assert.equal(hash(readFileSync(join(app, key))), hash(readFileSync(join(reference, key))), 'Mismatch: ' + key)
    }
    if (testApplication) console.log('Matched SHA-256 for ' + extracted.size + ' extracted files')
    const standalone = checkArchive(exe, payload, emitArchive)
    if (testApplication) await testApplication(app)
    return { installer: basename(exe), sha256, ...standalone, archiveBytes: payload.length, files: files.size, verifiedDigests: members.length }
  } finally {
    assert.equal(dirname(realpathSync(work)), base)
    rmSync(work, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (import.meta.main) {
  const { values: { exe } } = parseArgs({ options: { exe: { type: 'string' } } })
  assert.ok(exe, 'Usage: node tools/verify-installer.mjs --exe <setup.exe>')
  const result = await verifyInstaller(exe)
  console.log('Verified NSIS and embedded 7z integrity for ' + result.installer)
  console.log(result.files + ' files matched the unpacked inventory, ' + result.verifiedDigests + ' critical files matched by SHA-256')
  console.log('SHA-256  ' + result.sha256)
}
