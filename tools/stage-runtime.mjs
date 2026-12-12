import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const build = join(root, '.build')
const source = join(root, 'runtime')
const dest = join(build, 'runtime')
const modulesDir = join(dest, 'node_modules')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const pkg = json(join(root, 'package.json'))
const pins = json(join(source, 'package.json')).dependencies
const cli = join('@deepseek-ai', 'dsh')
const licenses = /^(?:licen[cs]es?|notices?|copying|copyright|patents|third[-_ ]party[-_ ]notices?)(?:$|[._ -])/i

function cleanOutput(dir) {
  if (dirname(dir) !== build || !['app', 'runtime'].includes(basename(dir))) throw Error('Unexpected output')
  for (const entry of [build, dir]) {
    if (existsSync(entry) && lstatSync(entry).isSymbolicLink()) throw Error('Linked build output: ' + entry)
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(dir, { recursive: true })
}

// A dedicated, locked installation. No pnpm store links or developer profiles
// belong in the product. Preserve nested versions and lazy native plugins.
export function copyRuntime() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.version !== 'v24.22.3') {
    throw Error('Package on Windows x64 with Node 24.22.3 (see runtime/node-LICENSE.txt)')
  }
  const installed = join(source, 'node_modules')
  for (const [name, version] of Object.entries(pins)) {
    if (json(join(installed, name, 'package.json')).version !== version) throw Error('Runtime mismatch: ' + name)
  }
  cleanOutput(dest)
  copyFileSync(process.execPath, join(dest, 'node.exe'))
  copyFileSync(join(source, 'node-LICENSE.txt'), join(dest, 'node-LICENSE.txt'))
  const notices = []
  cpSync(installed, modulesDir, { recursive: true, filter(file) {
    const path = relative(installed, file).split(sep).join('/')
    const name = basename(file)
    if (/^(?:\.pnpm|\.bin|\.modules\.yaml|\.pnpm-workspace-state-v1\.json)$/.test(name)) return false
    if (lstatSync(file).isSymbolicLink()) throw Error('Use runtime/pnpm-workspace.yaml with nodeLinker: hoisted: ' + path)
    if (licenses.test(name)) return true
    if (/\.(?:map|pdb|tsbuildinfo|d\.[mc]?ts)$/i.test(name)) return false
    if (/^(?:tests?|__tests__|benchmarks?|coverage|\.github)$/.test(name)) return false
    if (/\/prebuilds\/[^/]+$/.test(path) && name !== 'win32-x64') return false
    if (name === 'package.json' && /^(?:.*\/node_modules\/)?(?:@[^/]+\/)?[^/]+\/package\.json$/.test(path)) {
      const m = json(file)
      const refs = readdirSync(dirname(file)).filter(x => licenses.test(x)).sort()
      notices.push([m.name + '@' + m.version, typeof m.license === 'string' ? m.license : '', refs.map(f => 'node_modules/' + relative(installed, join(dirname(file), f)).split(sep).join('/')).join(', ')].join('  '))
    }
    return true
  } })
  const upstream = readFileSync(join(modulesDir, cli, 'LICENSE'), 'utf8')
  const extra = ['xterm', 'addon-fit'].map(name => readFileSync(join(root, 'node_modules', '@xterm', name, 'LICENSE'), 'utf8'))
  writeFileSync(join(dest, 'THIRD_PARTY_NOTICES.txt'), [
    'AIMatterLab ' + pkg.version, 'Based on DeepSeek Harness ' + pins['@deepseek-ai/dsh'] + ' with a customized client and integrated scientific tools.',
    upstream, 'Node.js ' + process.version + ' — node-LICENSE.txt',
    'Electron — LICENSE.electron.txt and LICENSES.chromium.html in the application folder',
    '@xterm/xterm', extra[0], '@xterm/addon-fit', extra[1], 'Runtime packages and included licenses', ...notices.sort(),
  ].join('\r\n\r\n'))
  console.log('Staged ' + notices.length + ' runtime packages')
}

const terminalAgent = 'node_modules/@lydell/node-pty-win32-x64/lib/windowsPtyAgent.js'

// @lydell/node-pty 1.2.0-beta.14 leaves its conout worker running when
// the child exits without another data event. Socket close comes after
// the last output chunk. The native dispose() is idempotent and drains it.
export function fixTerminalCleanup() {
  const file = join(dest, terminalAgent)
  const info = lstatSync(file)
  if (json(join(dirname(file), '../package.json')).version !== '1.2.0-beta.14' ||
    !info.isFile() || info.nlink !== 1 || lstatSync(dest).isSymbolicLink()) throw Error('Unexpected ConPTY package')
  const source = readFileSync(file, 'utf8')
  const anchor = 'this._conoutSocketWorker = new windowsConoutConnection_1.ConoutConnection(term.conout, this._useConptyDll);'
  const cleanup = "this._outSocket.once('close', () => this._conoutSocketWorker.dispose());"
  if (source.split(anchor).length !== 2 || source.includes(cleanup)) throw Error('Review ConPTY cleanup before packaging')
  writeFileSync(file, source.replace(anchor, anchor + '\n        ' + cleanup))
}

export function installScience() {
  const plugin = join(modulesDir, pkg.name)
  mkdirSync(plugin, { recursive: true })
  for (const item of ['dist', 'skills', 'cordis.patch.yml']) {
    cpSync(join(root, item), join(plugin, item), { recursive: true, filter: file => !file.endsWith('.d.ts') })
  }
  const { name, version, description, type, main, exports, license, dsh, engines, optionalDependencies } = pkg
  save(join(plugin, 'package.json'), { name, version, description, type, main, exports, license, dsh, engines, optionalDependencies })
  // DSH resolves modules from its installation manifest, before the user
  // profile layer. Only alter the private copy, never a pnpm hard link.
  const anchor = join(modulesDir, cli, 'package.json')
  const manifest = json(anchor)
  manifest.dependencies[name] = version
  save(anchor, manifest)
}

export function stageShell() {
  const app = join(build, 'app')
  cleanOutput(app)
  for (const dir of ['desktop', 'assets']) cpSync(join(root, dir), join(app, dir), { recursive: true })
  save(join(app, 'package.json'), {
    name: 'aimatterlab-full', productName: 'AIMatterLab', version: pkg.version,
    description: pkg.description, main: 'desktop/main.cjs', author: 'AIMatterLab', license: pkg.license,
  })
}

export async function stageRuntime() {
  copyRuntime()
  fixTerminalCleanup()
  installScience()
  const { brandRuntime } = await import('./brand-runtime.mjs')
  await brandRuntime({ modulesDir, version: pkg.version })
  const { configureNavigation } = await import('./product-navigation.mjs')
  await configureNavigation({ modulesDir })
  stageShell()
  const keys = ['node.exe', terminalAgent, 'node_modules/aimatterlab/cordis.patch.yml',
    ...['conversation', 'settings-general', 'settings-session-log', 'settings-models', 'settings-account', 'plugin-manager', 'entry-customization']
      .map(name => 'node_modules/@deepseek-ai/dsh-client-ui-' + name + '/lib/client.js'),
    'node_modules/aimatterlab/dist/client/client.js', 'node_modules/aimatterlab/dist/host/index.js',
    ...['client.js', 'index.js'].map(name => 'node_modules/@deepseek-ai/dsh-session-log-export/lib/' + name),
    'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml',
    'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html', 'node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml']
  const receipt = {
    version: pkg.version, node: process.version, dsh: pins['@deepseek-ai/dsh'],
    lock: sha256(join(source, 'pnpm-lock.yaml')),
    sha256: Object.fromEntries(keys.map(file => [file, sha256(join(dest, file))])),
  }
  save(join(dest, 'runtime.json'), receipt)
  console.log('AIMatterLab ' + pkg.version + ' · DSH ' + receipt.dsh + ' · Node ' + process.version)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await stageRuntime()
