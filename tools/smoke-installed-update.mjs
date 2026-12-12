// node tools/smoke-installed-update.mjs --dir <win-unpacked> [--live]
// Simulate the NSIS marker only in a disposable copy. No download or installation.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { _electron as electron } from 'playwright'
import { setupName, updateFeed, verifyUpdateConfig } from './update-artifacts.mjs'
import { verifyPackage } from './verify-package.mjs'
import host from '../desktop/host.cjs'

const { values: { dir, live } } = parseArgs({ options: { dir: { type: 'string' }, live: { type: 'boolean' } } })
assert.ok(dir && process.platform === 'win32' && process.arch === 'x64', 'Expected --dir <win-unpacked> on Windows x64')
const input = resolve(dir)
assert.ok(basename(input) === 'win-unpacked' && lstatSync(input).isDirectory(), 'Expected a real win-unpacked directory')
const source = realpathSync(input)
const marker = 'Uninstall AIMatterLab Full.exe'
assert.ok(!lstatSync(join(source, marker), { throwIfNoEntry: false }), 'Refusing an installed application')
const { version } = verifyPackage(source)
const next = version.replace(/\d+$/, n => String(Number(n) + 1))
const base = realpathSync(tmpdir())
const rel = relative(source, base)
assert.ok(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep), 'Temporary directory inside application')
const home = mkdtempSync(join(base, 'aimatterlab-installed-'))
const copy = join(home, '安装测试~1 [AIMatterLab]')

function isolatedEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATHEXT|SystemRoot|SystemDrive|ComSpec|WINDIR|ProgramFiles(?:\(x86\))?|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)))
  const PATH = ['System32', '', 'System32/WindowsPowerShell/v1.0', 'System32/OpenSSH']
    .map(d => join(process.env.SystemRoot, d)).join(';')
  return {
    ...env, PATH, USERPROFILE: home, HOME: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    TEMP: home, TMP: home, AIMATTERLAB_SMOKE: '1', AIMATTERLAB_USER_DATA: join(home, 'data'),
  }
}

// Distinguish a packaged CLI failure from Electron routing or renderer failure.
// Only diagnostic categories and module identifiers leave the temporary home.
async function diagnoseHost(env) {
  const profile = join(home, 'diagnostic')
  const { executable, args, options } = host.hostOptions(join(copy, 'resources/runtime'), profile, env)
  mkdirSync(options.cwd, { recursive: true })
  const child = spawn(executable, args, { ...options, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const service = host.supervise(child)
  let logs = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { logs = (logs + chunk).slice(-16384) })
  }
  try {
    const address = await service.ready
    const response = await fetch(address, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
    console.log('Isolated CLI started, HTTP status', response.status)
    await response.body?.cancel()
  } catch {
    const categories = logs.match(/\b(?:ERR_[A-Z_]+|EPIPE|ENOENT|EPERM|EACCES|EADDRINUSE|MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError|RangeError|SQLITE_[A-Z_]+)\b/g)
    const modules = [...logs.matchAll(/(?:package|module) ['"]([@a-z0-9_./-]+)['"]/gi)]
      .map(m => m[1]).filter(name => !name.startsWith('/'))
    const frames = [...logs.matchAll(/([a-z0-9._-]+\.[cm]?js:\d+:\d+)/gi)].map(m => m[1]).slice(0, 6)
    console.log('Isolated CLI failed', { code: child.exitCode, signal: child.signalCode, categories, modules, frames })
  } finally {
    await service.stop()
  }
}

async function check(app, page, env) {
  const probe = await app.evaluateHandle(async ({ app, session, BrowserWindow }, allowLive) => {
    const runtime = process.getBuiltinModule('module').createRequire(process.resourcesPath + '/runtime/package.json')
    const { NsisUpdater } = runtime('electron-updater')
    const { ElectronHttpExecutor } = runtime('electron-updater/out/electronHttpExecutor.js')
    const net = session.fromPartition('electron-updater')
    const forbid = () => { throw Error('Unexpected download or installation') }
    NsisUpdater.prototype.downloadUpdate = NsisUpdater.prototype.quitAndInstall = forbid
    if (!allowLive) net.webRequest.onBeforeRequest((_req, reply) => reply({ cancel: true }))

    const updater = new NsisUpdater()
    const config = await updater.configOnDisk.value
    const cache = await updater.getOrCreateDownloadHelper()
    const codes = []
    const fetch = net.fetch.bind(net)
    net.fetch = async (url, options) => {
      if (!allowLive || options.method !== 'GET' || options.credentials !== 'omit' ||
          !url.startsWith('https://api.github.com/repos/tensor4627/AIMatterLab/releases?')) throw Error('Unexpected release query')
      const response = await fetch(url, options)
      codes.push(response.status)
      return response
    }
    const requests = []
    return {
      state: {
        version: app.getVersion(), packaged: app.isPackaged, hidden: BrowserWindow.getAllWindows().every(w => !w.isVisible()),
        user: app.getPath('userData'), cache: cache.cacheDir, signed: Boolean(config.publisherName),
        updater: runtime('electron-updater/package.json').version, url: config.url,
      },
      codes, requests,
      simulate({ version, name, size }) {
        net.webRequest.onBeforeRequest((_req, reply) => reply({ cancel: true }))
        net.fetch = async () => ({ ok: true, json: async () => [{
          tag_name: 'dsh-full-v' + version, draft: false, prerelease: false, assets: [
            { name, size, state: 'uploaded', digest: 'sha256:' + 'b'.repeat(64) },
            { name: 'latest.yml', state: 'uploaded' }, { name: name + '.blockmap', state: 'uploaded' },
          ],
        }] })
        ElectronHttpExecutor.prototype.request = async options => {
          requests.push(options.protocol + '//' + options.hostname + options.path.split('?')[0])
          const sha512 = Buffer.alloc(64, 37).toString('base64')
          return JSON.stringify({ version, path: name, sha512, files: [{ url: name, size, sha512 }], releaseDate: new Date().toISOString() })
        }
      },
    }
  }, Boolean(live))
  const actual = await probe.evaluate(p => p.state)
  verifyUpdateConfig(copy, version, actual.signed)
  assert.deepEqual(actual, {
    version, packaged: true, hidden: true, user: env.AIMATTERLAB_USER_DATA,
    cache: join(env.LOCALAPPDATA, 'aimatterlab-full-updater'), signed: actual.signed,
    updater: '6.8.9', url: updateFeed(version).url,
  })
  const win = await app.browserWindow(page)
  await win.evaluate(w => w.webContents.setBackgroundThrottling(false))
  try {
    await page.waitForURL(url => url.protocol === 'chrome-error:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1') ||
      (url.protocol === 'file:' && /^#(startup|science|renderer|lost)$/.test(url.hash)),
      { waitUntil: 'commit', timeout: 165000 })
    const current = new URL(page.url())
    assert.equal(current.protocol, 'http:', 'Unexpected app status ' + current.hash)
    assert.equal(current.hostname, '127.0.0.1')
    await page.locator('.aml-home h1').waitFor({ timeout: 45000 })
  } catch (error) {
    const current = new URL(page.url())
    const code = await page.evaluate(() => document.body?.innerText.match(/\bERR_[A-Z_]+\b/)?.[0]).catch(() => null)
    const stage = ['workspace', 'harness', 'science'].filter(name =>
      lstatSync(join(env.AIMATTERLAB_USER_DATA, name), { throwIfNoEntry: false })?.isDirectory())
    console.log('Desktop navigation', current.protocol, current.protocol === 'file:' ? current.hash : '', code, stage)
    await diagnoseHost(env)
    throw error
  }
  const initial = await page.evaluate(() => window.aimatterlabUpdates.getState())
  assert.equal(initial.manualOnly, false)
  assert.equal(initial.phase, 'idle')
  console.log('PASS · installed-mode IPC, packaged NsisUpdater and isolated cache')
  if (live) {
    const real = await page.evaluate(() => window.aimatterlabUpdates.check())
    const codes = await probe.evaluate(p => p.codes)
    assert.ok(codes.length && codes.every(n => n === 200) && ['unavailable', 'available'].includes(real.phase),
      'GitHub check failed ' + JSON.stringify({ codes, phase: real.phase }))
    console.log('PASS · read-only GitHub check', codes, real.phase)
  }
  const size = 5000
  await probe.evaluate((p, data) => p.simulate(data), { version: next, name: setupName(next, actual.signed), size })
  const result = await page.evaluate(() => window.aimatterlabUpdates.check())
  assert.deepEqual(await probe.evaluate(p => p.requests), [updateFeed(next).url + 'latest.yml'])
  assert.equal(result.phase, 'available')
  assert.equal(result.manualOnly, false)
  assert.equal(result.version, next)
  assert.equal(result.total, size)
  await probe.dispose()
  console.log('PASS · simulated Full release', next, 'via latest.yml without download')
}

try {
  const env = isolatedEnvironment()
  for (const d of [env.APPDATA, env.LOCALAPPDATA]) mkdirSync(d)
  const result = spawnSync(join(process.env.SystemRoot, 'System32/robocopy.exe'),
    [source, copy, '/E', '/XJ', '/MT:6', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NP'],
    { cwd: home, env, windowsHide: true, timeout: 240000 })
  assert.ok(result.status !== null && result.status < 8, 'Application copy failed ' + result.status)
  assert.equal(dirname(realpathSync(copy)), home)
  writeFileSync(join(copy, marker), '', { flag: 'wx' })
  const app = await electron.launch({
    executablePath: join(copy, 'AIMatterLab Full.exe'), cwd: home, env, timeout: 60000,
    args: ['--lang=zh-CN', '--disable-background-networking'],
  })
  try {
    await check(app, await app.firstWindow({ timeout: 30000 }), env)
  } finally {
    await app.close()
  }
} finally {
  assert.equal(dirname(realpathSync(home)), base)
  assert.ok(basename(home).startsWith('aimatterlab-installed-'))
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
