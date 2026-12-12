import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createHash } from 'node:crypto'

const verifier = await import(new URL('../tools/verify-package.mjs', import.meta.url).href)

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'aml-package-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'win-unpacked')
  const runtime = join(dir, 'resources/runtime')
  const put = (path: string, data: object) => {
    const dest = join(runtime, path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, JSON.stringify(data))
  }
  mkdirSync(runtime, { recursive: true })
  return { base, dir, runtime, put }
}

test('release inventory rejects profile data and directory redirects without traversing them', t => {
  for (const path of ['profiles/web/cordis.patch.yml', 'science/settings.json', 'userData/agents/data.json',
    'node_modules/aimatterlab/tools.json', '.credentials.yaml', '.aimatterlab/workflow.json']) {
    const { dir, put } = fixture(t)
    put(path, {})
    assert.throws(() => verifier.inventory(dir), /Private or development data/)
  }
  const { base, dir, runtime, put } = fixture(t)
  put('node_modules/vendor/providers/data/models.json', {})
  assert.equal(verifier.inventory(dir).size, 1)
  symlinkSync(base, join(runtime, 'external'), 'junction')
  assert.throws(() => verifier.inventory(dir), /Linked file/)
})

test('release dependency closure is confined to the packaged runtime even inside a developer checkout', t => {
  const { dir, put } = fixture(t)
  const check = () => verifier.checkDependencies(dir, verifier.inventory(dir))
  put('node_modules/@test/host/package.json', { name: 'host', dependencies: { impl: '1' } })
  put('node_modules/@test/host/node_modules/impl/package.json', {
    name: 'impl', peerDependencies: { api: '1', optional: '2' }, peerDependenciesMeta: { optional: { optional: true } },
  })
  put('../node_modules/api/package.json', { name: 'api' })
  assert.throws(check, /Missing dependency impl → api/)
  put('node_modules/api/package.json', { name: 'api' })
  assert.equal(check(), 3)
})

test('release receipt rejects version drift, digest omissions and paths outside the runtime', t => {
  const { dir, put, runtime } = fixture(t)
  const read = (path: string) => readFileSync(join(import.meta.dirname, '..', path))
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const receipt = {
    version: JSON.parse(read('package.json').toString()).version,
    node: 'v24.22.3', dsh: JSON.parse(read('runtime/package.json').toString()).dependencies['@deepseek-ai/dsh'],
    lock: digest(read('runtime/pnpm-lock.yaml')), sha256: {} as Record<string, string>,
  }
  const check = () => verifier.checkReceipt(runtime, verifier.inventory(dir))
  put('runtime.json', { ...receipt, version: 'invalid' })
  assert.throws(check, assert.AssertionError)
  put('runtime.json', receipt)
  assert.throws(check, /Missing receipt entry/)
  for (const key of verifier.requiredDigests) {
    put(key, {})
    receipt.sha256[key] = digest(Buffer.from('{}'))
  }
  put('runtime.json', receipt)
  assert.equal(check().version, receipt.version)
  for (const id of ['dsh-base/cordis.patch.yml', 'dsh-client-ui-settings-session-log/lib/client.js']) {
    const sha256 = { ...receipt.sha256 }
    delete sha256['node_modules/@deepseek-ai/' + id]
    put('runtime.json', { ...receipt, sha256 })
    assert.throws(check, /Missing receipt entry/)
  }
  put('runtime.json', { ...receipt, sha256: { ...receipt.sha256, '../unrelated': 'x' } })
  assert.throws(check, /Unknown receipt path/)
  put('runtime.json', receipt)
  put('node.exe', { changed: true })
  assert.throws(check, /Digest mismatch/)
})

test('both upload defaults must be explicitly off in the pinned base profile', () => {
  const entry = (id: string) => '    - id: ' + id + "\n      name: '@deepseek-ai/dsh-" + id + "'\n      config:\n        enabled: false\n\n"
  const log = entry('session-log-deepseek')
  const inventory = entry('plugin-package-inventory-deepseek')
  verifier.checkPrivacyDefaults(log + inventory)
  assert.throws(() => verifier.checkPrivacyDefaults(log + log + inventory), /Unsafe default/)
  assert.throws(() => verifier.checkPrivacyDefaults(log.replace('false', 'true') + inventory), /Unsafe default/)
  assert.throws(() => verifier.checkPrivacyDefaults(log + inventory.replace('enabled: false', '')), /Unsafe default/)
})

test('Windows shell and installer share the independent application ID', () => {
  const main = "app.setAppUserModelId('org.aimatterlab.full')"
  const builder = "appId: 'org.aimatterlab.full'"
  verifier.checkWindowsIdentity(main, builder)
  assert.throws(() => verifier.checkWindowsIdentity(main.replace('.full', ''), builder))
  assert.throws(() => verifier.checkWindowsIdentity(main, builder.replace('.full', '')))
})
