import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { setupName, updateFeed, verifyUpdateArtifacts, verifyUpdateConfig, writeDirectoryUpdateConfig } from './update-artifacts.mjs'
import { verifyPackage } from './verify-package.mjs'
import { Arch, build, Platform } from 'electron-builder'

const { values: { dir, signed } } = parseArgs({
  options: { dir: { type: 'boolean' }, signed: { type: 'boolean' } },
})
const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const version = require('../package.json').version
const stage = join(root, '.build')
const runtime = join(stage, 'runtime')
const receipt = JSON.parse(readFileSync(join(runtime, 'runtime.json'), 'utf8'))
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
if (receipt.version !== version || receipt.lock !== hash(join(root, 'runtime/pnpm-lock.yaml'))) {
  throw Error('Rebuild the runtime for this version and lockfile')
}
function verify(base) {
  for (const [path, digest] of Object.entries(receipt.sha256)) {
    if (hash(join(base, path)) !== digest) throw Error('Runtime mismatch: ' + path)
  }
}
verify(runtime)
const suffix = signed ? '' : '-unsigned'
const out = join(root, 'artifacts', version, 'win-x64' + suffix)
const name = setupName(version, signed)
const targets = Platform.WINDOWS.createTarget(dir ? 'dir' : 'nsis', Arch.x64)
if (!signed) {
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL ??= '3'
}
await build({
  targets, projectDir: root, publish: 'never',
  config: {
    appId: 'org.aimatterlab.full',
    productName: 'AIMatterLab Full',
    copyright: 'Copyright © AIMatterLab contributors',
    directories: { app: join(stage, 'app'), output: out },
    electronVersion: require('electron/package.json').version,
    electronDist: dirname(require('electron')),
    electronLanguages: ['en-US', 'zh-CN', 'zh-TW'],
    asar: true, npmRebuild: false, compression: 'normal',
    // PublishManager writes app-update.yml and latest.yml locally even with publish: 'never'.
    publish: [updateFeed(version)], detectUpdateChannel: false,
    forceCodeSigning: Boolean(signed),
    win: { icon: join(root, 'assets/aimatterlab.ico'), signExecutable: Boolean(signed), verifyUpdateCodeSignature: Boolean(signed) },
    nsis: {
      artifactName: name, oneClick: false, perMachine: false, differentialPackage: true,
      createDesktopShortcut: true, createStartMenuShortcut: true,
      shortcutName: 'AIMatterLab Full', allowToChangeInstallationDirectory: true,
      runAfterFinish: false, deleteAppDataOnUninstall: false,
    },
    // DSH resolves its plugins from disk. Keep the runtime outside the shell
    // archive and the builder's dependency pruner, including nested packages.
    afterPack: async context => {
      if (dir) await writeDirectoryUpdateConfig(context)
      const installed = join(context.appOutDir, 'resources', 'runtime')
      cpSync(runtime, installed, { recursive: true, force: false, errorOnExist: true })
      verify(installed)
    },
  },
})
const exe = join(out, 'win-unpacked', 'AIMatterLab Full.exe')
if (!existsSync(exe)) throw Error('Desktop executable missing')
verifyUpdateConfig(dirname(exe), version, signed)
console.log('Packaged application verified', verifyPackage(dirname(exe)))
if (!dir) {
  console.log('Windows update verified', verifyUpdateArtifacts(out, version, signed))
  const setup = join(out, name)
  writeFileSync(setup + '.sha256', hash(setup) + '  ' + basename(setup) + '\n')
  console.log(setup)
}
console.log(exe)
