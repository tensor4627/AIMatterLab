// Check the actual unpacked Windows product without running any bundled code.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const root = resolve(import.meta.dirname, '..')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('electron-builder'))
const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar')

function checkPublicPath(path) {
  assert.doesNotMatch(path,
    /(?:^|\/)(?:\.git|\.pnpm|\.npmrc|\.env(?:\..*)?|\.?credentials\.ya?ml|\.dsh|\.ssh|\.agents|\.aimatterlab(?:-full)?|aimatterlab\.db(?:-.*)?|profiles|settings\.json|tools\.json)(?:\/|$)/i,
    'Private or development data in package: ' + path)
  // Dependencies include their own "data" and "agents" code directories.
  assert.doesNotMatch(path, /^(?:resources\/(?:runtime\/)?)?(?:userData|appData|harness|science|agents|workspace|data)(?:\/|$)/i,
    'Private or development data in package: ' + path)
}

export function inventory(dir) {
  const entries = new Set()
  function walk(folder) {
    for (const item of readdirSync(join(dir, folder), { withFileTypes: true })) {
      const path = folder ? folder + '/' + item.name : item.name
      assert.ok(!item.isSymbolicLink(), 'Linked file in package: ' + path)
      checkPublicPath(path)
      if (item.isDirectory()) walk(path)
      else {
        assert.ok(item.isFile(), 'Unexpected entry: ' + path)
        entries.add(path)
      }
    }
  }
  assert.ok(lstatSync(dir).isDirectory(), 'Expected an unpacked directory')
  walk('')
  return entries
}

// Only consider dependencies physically installed below runtime/node_modules.
// require.resolve() on its own can incorrectly pass via a developer checkout.
export function checkDependencies(dir, files) {
  const base = 'resources/runtime/node_modules/'
  let count = 0
  for (const file of files) {
    if (!file.startsWith(base) || !/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(file)) continue
    const manifest = json(join(dir, file))
    count++
    const dependencies = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})])
    for (const dep of dependencies) {
      if (manifest.optionalDependencies?.[dep] || manifest.peerDependenciesMeta?.[dep]?.optional && !manifest.dependencies?.[dep]) continue
      let folder = file.slice(0, -'package.json'.length)
      while (!files.has(folder + 'node_modules/' + dep + '/package.json')) {
        const parent = folder.lastIndexOf('node_modules/')
        assert.ok(parent >= base.length - 'node_modules/'.length, 'Missing dependency ' + manifest.name + ' → ' + dep)
        folder = folder.slice(0, parent)
      }
    }
  }
  return count
}

const basePatch = 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml'
export const requiredDigests = [
  'node.exe', 'node_modules/@lydell/node-pty-win32-x64/lib/windowsPtyAgent.js', basePatch, 'node_modules/aimatterlab/cordis.patch.yml',
  ...['client.js', 'index.js'].map(name => 'node_modules/@deepseek-ai/dsh-session-log-export/lib/' + name),
  'node_modules/aimatterlab/dist/client/client.js', 'node_modules/aimatterlab/dist/host/index.js',
  'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html', 'node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml',
  ...['conversation', 'settings-general', 'settings-models', 'settings-account', 'settings-session-log',
    'plugin-manager', 'entry-customization'].map(id => 'node_modules/@deepseek-ai/dsh-client-ui-' + id + '/lib/client.js'),
]

export function checkPrivacyDefaults(source) {
  const rows = source.replaceAll('\r\n', '\n').split(/^    - id: /m)
  for (const id of ['session-log-deepseek', 'plugin-package-inventory-deepseek']) {
    const entries = rows.filter(row => row.startsWith(id + '\n'))
    const expected = id + "\n      name: '@deepseek-ai/dsh-" + id + "'\n      config:\n        enabled: false"
    assert.ok(entries.length === 1 && entries[0].split('\n\n')[0].trimEnd() === expected, 'Unsafe default: ' + id)
  }
}

export function checkWindowsIdentity(main, builderSource) {
  assert.match(main, /app\.setAppUserModelId\('org\.aimatterlab\.full'\)/)
  assert.match(builderSource, /appId: 'org\.aimatterlab\.full'/)
}

export function checkReceipt(runtime, files) {
  const receipt = json(join(runtime, 'runtime.json'))
  assert.equal(receipt.version, json(join(root, 'package.json')).version)
  assert.equal(receipt.node, 'v24.22.3')
  assert.equal(receipt.dsh, json(join(root, 'runtime/package.json')).dependencies['@deepseek-ai/dsh'])
  assert.equal(receipt.lock, hash(join(root, 'runtime/pnpm-lock.yaml')))
  for (const key of requiredDigests) {
    assert.ok(Object.hasOwn(receipt.sha256, key), 'Missing receipt entry: ' + key)
  }
  for (const [key, digest] of Object.entries(receipt.sha256)) {
    assert.ok(files.has('resources/runtime/' + key), 'Unknown receipt path: ' + key)
    assert.equal(hash(join(runtime, key)), digest, 'Digest mismatch: ' + key)
  }
  return receipt
}

export function verifyPackage(dir) {
  const files = inventory(dir)
  const runtime = join(dir, 'resources', 'runtime')
  const { version, node, dsh } = checkReceipt(runtime, files)
  const packages = checkDependencies(dir, files)
  const archive = join(dir, 'resources/app.asar')
  const extract = file => asar.extractFile(archive, file, false)
  for (const path of asar.listPackage(archive)) checkPublicPath(path.replaceAll('\\', '/').replace(/^\//, ''))
  checkWindowsIdentity(extract('desktop/main.cjs').toString('utf8'), readFileSync(join(root, 'tools/package-desktop.mjs'), 'utf8'))
  const shell = JSON.parse(extract('package.json').toString('utf8'))
  assert.equal(shell.version, version)
  assert.equal(shell.name, 'aimatterlab-full')
  assert.equal(shell.main, 'desktop/main.cjs')
  for (const file of [...readdirSync(join(root, 'desktop')).map(name => 'desktop/' + name), 'assets/aimatterlab.ico']) {
    assert.ok(extract(file).equals(readFileSync(join(root, file))), 'Packaged shell differs: ' + file)
  }

  const read = file => readFileSync(join(runtime, file), 'utf8')
  checkPrivacyDefaults(read(basePatch))
  const modules = 'node_modules/'
  const dshPkg = modules + '@deepseek-ai/dsh'
  const plugin = modules + 'aimatterlab/'
  const manifest = JSON.parse(read(dshPkg + '/package.json'))
  assert.equal(JSON.parse(read('node_modules/electron-updater/package.json')).version, '6.8.9')
  assert.ok(files.has('resources/app-update.yml'))
  assert.equal(manifest.version, dsh)
  assert.equal(manifest.dependencies.aimatterlab, version)
  assert.equal(JSON.parse(read(plugin + 'package.json')).version, version)
  assert.match(read(plugin + 'cordis.patch.yml'), /name:\s+aimatterlab\b/)
  assert.match(read(plugin + 'dist/client/client.js'), /settings\.section/)
  assert.match(read(dshPkg + '-web-frontend/dist/index.html'), /<title>AIMatterLab<\/title>/)
  assert.doesNotMatch(read(dshPkg + '-web-app/cordis.patch.yml'), /- id: ui-brand-official\b/)
  assert.ok(read(dshPkg + '-client-ui-settings-general/lib/client.js').includes('AIMatterLab ' + version))
  for (const file of [
    dshPkg + '/lib/bin.js', dshPkg + '-web-app/lib/index.js', dshPkg + '-llm-pi-ai/lib/index.js',
    dshPkg + '-client-ui-settings-models/lib/client.js', plugin + 'dist/host/tools.js',
    modules + '@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty.node',
    ...readdirSync(join(root, 'skills'), { withFileTypes: true }).filter(item => item.isDirectory())
      .map(item => plugin + 'skills/' + item.name + '/SKILL.md'),
  ]) assert.ok(files.has('resources/runtime/' + file), 'Missing bundled file: ' + file)

  for (const file of ['AIMatterLab Full.exe', 'LICENSE.electron.txt', 'LICENSES.chromium.html']) {
    assert.ok(files.has(file) && lstatSync(join(dir, file)).size > 0, 'Missing application file: ' + file)
  }
  const notices = read('THIRD_PARTY_NOTICES.txt')
  assert.ok(notices.includes(read(dshPkg + '/LICENSE').trim()))
  assert.ok(notices.includes('@xterm/xterm') && notices.includes('@xterm/addon-fit'))
  assert.match(read('node-LICENSE.txt'), /Copyright Node\.js contributors/)
  return { version, node, dsh, packages, files: files.size }
}

if (import.meta.main) {
  const { values: { dir } } = parseArgs({ options: { dir: { type: 'string' } } })
  assert.ok(dir, 'Usage: node tools/verify-package.mjs --dir <win-unpacked>')
  console.log(verifyPackage(resolve(dir)))
}
