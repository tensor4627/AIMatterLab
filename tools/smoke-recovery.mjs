import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { _electron as electron } from 'playwright'

const { values: { exe } } = parseArgs({ options: { exe: { type: 'string' } } })
const executablePath = exe ? resolve(exe) : createRequire(import.meta.url)('electron')
const args = ['--lang=zh-CN', ...(exe ? [] : [resolve(import.meta.dirname, '../desktop/main.cjs')])]
const home = await mkdtemp(join(tmpdir(), 'aimatterlab-recovery-'))
const profile = join(home, 'isolated profile')
const blocker = join(profile, 'workspace')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATHEXT|SystemRoot|SystemDrive|ComSpec|WINDIR|ProgramFiles(?:\(x86\))?|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)))
Object.assign(env, {
  PATH: process.platform === 'win32'
    ? ['System32', '', 'System32/WindowsPowerShell/v1.0', 'System32/OpenSSH'].map(dir => join(process.env.SystemRoot, dir)).join(';')
    : process.env.PATH,
  USERPROFILE: home, HOME: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
  TEMP: home, TMP: home, AIMATTERLAB_SMOKE: '1', AIMATTERLAB_USER_DATA: profile,
})

// Check just the ephemeral port advertised by this test's own authenticated window.
function listening(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(2000, () => socket.destroy(new Error('Local connection check timed out')))
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error))
  })
}

async function checkSingleInstance(app, origin) {
  await app.evaluate(({ app }) => {
    globalThis.secondInstanceObserved = new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 25000)
      app.once('second-instance', () => { clearTimeout(timer); resolve(true) })
    })
  })
  const duplicate = spawn(executablePath, args, {
    cwd: home, env, windowsHide: true, stdio: 'ignore', timeout: 20000,
  })
  const [code, signal] = await once(duplicate, 'exit')
  assert.equal(signal, null, 'Second instance did not exit naturally')
  assert.equal(code, 0, 'Second instance failed to hand off')
  assert.equal(await app.evaluate(() => globalThis.secondInstanceObserved), true, 'First instance did not receive a handoff')
  assert.equal(app.windows().length, 1, 'Duplicate window in the primary process')
  assert.equal(new URL(app.windows()[0].url()).origin, origin, 'Primary window changed origin')
}

// Observe only the next private host created by this test's hidden Electron
// process. No process lookup or PID signalling. The host owns its IPC teardown.
async function watchTestHost(instance) {
  return instance.evaluateHandle(({ app }, { home, profile, devRuntime }) => {
    const path = process.getBuiltinModule('path')
    const canonical = process.getBuiltinModule('fs').realpathSync.native
    const runtime = canonical(app.isPackaged ? path.join(process.resourcesPath, 'runtime') : devRuntime)
    const data = canonical(profile)
    const isolated = () => process.env.AIMATTERLAB_SMOKE === '1'
      && process.env.AIMATTERLAB_USER_DATA === profile && app.getPath('userData') === profile
      && process.env.TEMP === home && path.dirname(profile) === home
    if (!isolated()) throw new Error('Expected an isolated smoke-test profile')
    const channel = process.getBuiltinModule('diagnostics_channel').channel('tracing:child_process.spawn:start')
    let target
    function capture({ process: child, options }) {
      if (options.file !== path.join(runtime, 'node.exe') || options.cwd !== path.join(data, 'workspace')) return
      if (!options.args.includes(path.join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'))) return
      if (!options.envPairs.includes('DSH_HOME=' + path.join(data, 'harness'))) return
      if (!options.envPairs.includes('AIMLAB_DATA_DIR=' + path.join(data, 'science'))) return
      channel.unsubscribe(capture)
      target = child
    }
    channel.subscribe(capture)
    return () => {
      channel.unsubscribe(capture)
      if (!isolated() || !target?.connected) throw new Error('Private test host IPC was not captured')
      target.disconnect()
    }
  }, { home, profile, devRuntime: resolve(import.meta.dirname, '../.build/runtime') })
}

async function retryWorkspace(page, window) {
  await page.waitForLoadState('load')
  await page.getByRole('link', { name: '重试', exact: true }).click()
  await page.waitForURL(url => url.hash === '#loading' || url.protocol === 'http:', { timeout: 10000 })
  await page.waitForURL(url => url.protocol === 'http:' || /^#(lost|startup|science|renderer)$/.test(url.hash), { timeout: 120000 })
  const url = new URL(page.url())
  assert.equal(url.protocol, 'http:', 'Retry returned to the error page ' + url.hash)
  assert.equal(url.hostname, '127.0.0.1')
  assert.ok(!url.search && !url.hash)
  const port = Number(url.port)
  assert.ok(port > 0)
  await page.locator('.aml-home h1').waitFor({ timeout: 30000 })
  assert.equal(await window.evaluate(win => win.isVisible()), false)
  assert.ok(await page.evaluate(async () => {
    const reply = await fetch('/aimlab/bootstrap')
    return reply.ok && Boolean((await reply.json()).settings)
  }))
  assert.equal(await listening(port), true)
  return url
}

let phase = 'isolated launch'
try {
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, profile]) await mkdir(dir)
  // A file where the host must create its workspace reliably simulates an
  // unavailable directory without altering permissions or the installed app.
  await writeFile(blocker, '', { flag: 'wx' })
  const app = await electron.launch({ executablePath, args, env, cwd: home, timeout: 60000 })
  let port
  try {
    const page = await app.firstWindow({ timeout: 30000 })
    const window = await app.browserWindow(page)
    await window.evaluate(win => win.webContents.setBackgroundThrottling(false))
    assert.equal(await window.evaluate(win => win.isVisible()), false)
    phase = 'startup error screen'
    await page.waitForURL(url => url.protocol === 'file:' && url.hash === '#startup', { timeout: 30000 })
    await page.getByText('本地服务启动失败', { exact: true }).waitFor()
    const interrupt = await watchTestHost(app)
    await unlink(blocker)
    phase = 'retry after workspace recovery'
    const url = await retryWorkspace(page, window)
    port = Number(url.port)
    console.log('PASS · failed startup, retry and authenticated science workspace')
    phase = 'single-instance handoff'
    await checkSingleInstance(app, url.origin)
    assert.equal(await window.evaluate(win => win.isVisible()), false, 'Primary window was shown')
    assert.equal(await listening(port), true, 'Original listener exited')
    console.log('PASS · second instance handed off to the original hidden window')
    phase = 'lost host notice'
    await interrupt.evaluate(disconnect => disconnect())
    await interrupt.dispose()
    await page.waitForURL(url => url.protocol === 'file:' && url.hash === '#lost', { timeout: 20000 })
    await page.getByText('本地服务已停止', { exact: true }).waitFor()
    await page.getByText(/避免重复提交/).waitFor()
    assert.equal(await listening(port), false, 'Interrupted listener still active')
    phase = 'retry after private IPC disconnect'
    port = Number((await retryWorkspace(page, window)).port)
    console.log('PASS · private host disconnect, lost-service notice and authenticated recovery')
    phase = 'host shutdown'
  } finally {
    await app.close()
  }
  for (let i = 0; i < 50 && await listening(port); i++) await delay(100)
  assert.equal(await listening(port), false, 'Application listener survived shutdown')
  console.log('PASS · application listener released after exit')
} catch (error) {
  console.error('FAIL · ' + phase + ' · ' + error.message.split('\n')[0].replace(/https?:\/\/\S+/gi, '[url]'))
  process.exitCode = 1
} finally {
  if (dirname(home) === resolve(tmpdir())) await rm(home, { recursive: true, force: true, maxRetries: 5 })
}
