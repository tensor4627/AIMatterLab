import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { verifyPackage } from './verify-package.mjs'
import { verifyInstaller } from './verify-installer.mjs'

const root = resolve(import.meta.dirname, '..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const { values: { signed, verifyOnly, archive } } = parseArgs({
  options: { signed: { type: 'boolean' }, verifyOnly: { type: 'boolean' }, archive: { type: 'boolean' } },
})
const suffix = signed ? '' : '-unsigned'
const out = join(root, 'artifacts', version, 'win-x64' + suffix)
const installer = join(out, 'AIMatterLab-Full-' + version + '-win-x64' + suffix + '-setup.exe')
function run(tool, ...args) {
  execFileSync(process.execPath, [join(root, 'tools', tool + '.mjs'), ...args],
    { cwd: root, stdio: 'inherit', windowsHide: true })
}

if (!verifyOnly) run('package-desktop', ...signed ? ['--signed'] : [])
if (signed) {
  const { verifyWindowsSignatures } = await import('./verify-signature.mjs')
  verifyWindowsSignatures(installer, join(out, 'win-unpacked', 'AIMatterLab Full.exe'))
}
console.log('Desktop verification', verifyPackage(join(out, 'win-unpacked')))
const result = await verifyInstaller(installer, {
  emitArchive: !verifyOnly || archive,
  testApplication(app) {
    console.log('Relocated application verification', verifyPackage(app))
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|SystemDrive|ComSpec|WINDIR|TEMP|TMP|PROCESSOR_ARCHITECTURE)$/i.test(key)))
    execFileSync(join(app, 'resources/runtime/node.exe'), [join(root, 'tools/smoke-terminal.cjs')], {
      cwd: app, stdio: 'inherit', windowsHide: true, timeout: 20000, env,
    })
    for (const test of ['smoke-desktop', 'smoke-navigation', 'smoke-animation', 'smoke-recovery']) {
      run(test, '--exe', join(app, 'AIMatterLab Full.exe'))
    }
  },
})
console.log('Installer verification', result)
console.log('Verified Windows x64 ·', installer)
