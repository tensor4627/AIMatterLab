import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { _electron as electron } from 'playwright'

const root = resolve(import.meta.dirname, '..')
const { values: { exe } } = parseArgs({ options: { exe: { type: 'string' } } })
const executablePath = exe && resolve(exe)
const evidence = join(root, '.build', 'evidence', exe ? 'packaged' : 'dev')
await mkdir(evidence, { recursive: true })

// A new home on every run. Never inherit SSH agent variables, provider keys,
// plugin settings or a developer checkout as the initial working directory.
const home = await mkdtemp(join(tmpdir(), 'aimatterlab-smoke-'))
const userData = join(home, 'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATHEXT|SystemRoot|SystemDrive|ComSpec|WINDIR|ProgramFiles(?:\(x86\))?|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)))
Object.assign(env, {
  PATH: process.env.PATH, USERPROFILE: home, HOME: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
  TEMP: home, TMP: home, AIMATTERLAB_SMOKE: '1', AIMATTERLAB_USER_DATA: userData,
})
if (exe && process.platform === 'win32') {
  const windows = process.env.SystemRoot
  env.PATH = ['System32', '', 'System32/WindowsPowerShell/v1.0', 'System32/OpenSSH']
    .map(folder => join(windows, folder)).join(';')
}
for (const dir of [env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir)
const pageWindows = new WeakMap()
let step = 'launch'

async function capture(page, name) {
  assert.ok(!/token=/i.test(page.url()), 'Unexpected credential in the window URL')
  // A hidden packaged window can stop compositing between two CDP
  // screenshots. Request a native frame without exposing the window.
  // Wait for the newly mounted view and its finite transitions to paint.
  await page.evaluate(async () => {
    await document.fonts.ready
    const transitions = document.getAnimations().filter(a =>
      a.playState === 'running' && a.effect?.getComputedTiming().endTime <= 1000)
    await Promise.race([Promise.allSettled(transitions.map(a => a.finished)), new Promise(r => setTimeout(r, 1000))])
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  })
  const bytes = await pageWindows.get(page).evaluate(async win => {
    const frame = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
    if (frame.isEmpty() || win.isVisible()) throw new Error('Expected a frame from a hidden window')
    return frame.toPNG().toString('base64')
  })
  await writeFile(join(evidence, name + '.png'), Buffer.from(bytes, 'base64'))
}

export async function waitForScienceMode(page, enabled) {
  // Neither the loading state nor a failed initial read counts as a saved choice.
  const state = enabled ? 'enabled' : 'off'
  await page.locator('.aml-mode-pill:enabled[data-state="' + state + '"][aria-pressed="' + enabled + '"]').waitFor()
}

async function verifyScienceSwitch(page) {
  const change = async enabled => {
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/aimlab/mode' && r.request().method() === 'POST'),
      page.locator('.aml-mode-pill').click(),
    ])
    assert.equal(response.status(), 200)
    const saved = response.request().postDataJSON()
    assert.ok(typeof saved.sessionId === 'string' && saved.sessionId)
    assert.equal(saved.enabled, enabled)
    assert.deepEqual(await response.json(), { enabled })
    await waitForScienceMode(page, enabled)
    return saved.sessionId
  }
  const sessionId = await change(false)
  await page.reload()
  await waitForScienceMode(page, false)
  assert.equal(await change(true), sessionId, 'Expected the same session after reloading')
}

async function visit(restart, extension) {
  step = restart ? 'restart' : 'first launch'
  const app = await electron.launch({
    executablePath, cwd: home, env, timeout: 60000,
    args: ['--lang=zh-CN', ...(exe ? [] : [join(root, 'desktop', 'main.cjs')])],
  })
  let page
  try {
    page = await app.firstWindow({ timeout: 30000 })
    const errors = []
    page.on('pageerror', error => errors.push(error.name))
    page.setDefaultTimeout(15000)
    await page.waitForURL(url => url.protocol === 'http:' ||
      (url.protocol === 'file:' && /^#(startup|science|renderer|lost)$/.test(url.hash)), { waitUntil: 'commit', timeout: 165000 })
    const url = new URL(page.url())
    assert.equal(url.protocol, 'http:', 'Desktop launch failed ' + url.hash)
    assert.equal(url.hostname, '127.0.0.1')
    assert.ok(!url.search, 'Unexpected parameters in the application URL')
    assert.equal(url.hash, '')
    const window = await app.browserWindow(page)
    pageWindows.set(page, window)
    await window.evaluate(win => win.webContents.setBackgroundThrottling(false))
    const boundaries = await window.evaluate(win => {
      const { sandbox, contextIsolation, nodeIntegration } = win.webContents.getLastWebPreferences()
      return { hidden: !win.isVisible(), title: win.getTitle(), sandbox, contextIsolation, nodeIntegration }
    })
    assert.deepEqual(boundaries, {
      hidden: true, title: 'AIMatterLab', sandbox: true, contextIsolation: true, nodeIntegration: false,
    })
    step = 'branded home'
    const hero = page.locator('.aml-home')
    const dialog = page.locator('[data-shortcut-modal="settings"]')
    const science = dialog.locator('[data-aml-settings="science"]')
    const interval = science.getByRole('spinbutton')
    await hero.locator('h1').waitFor({ timeout: 30000 })
    assert.equal(await hero.locator('.aml-wordmark').innerText(), 'AIMatterLab')
    assert.match(await page.title(), /AIMatterLab/)
    assert.ok(!/DeepSeek Harness|\bDSH\b/i.test(await page.locator('body').innerText()))
    if (extension) {
      await extension({ app, page, dialog, hero, screenshot: name => capture(page, name), phase: label => { step = label } })
      assert.deepEqual(errors, [], 'Uncaught renderer errors')
      return
    }
    step = 'science enabled on a fresh session'
    await waitForScienceMode(page, true)
    if (restart) {
      step = 'persisted settings'
      await hero.getByRole('button', { name: /科学计算设置|Scientific computing/ }).click()
      assert.equal(await interval.inputValue(), '37')
      console.log('PASS · persisted science settings after process restart')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      step = 'persisted session opt-out and re-enable'
      await verifyScienceSwitch(page)
      assert.deepEqual(errors, [], 'Uncaught renderer errors')
      console.log('PASS · science defaults on, stays off after reload and re-enables in the same session')
      return
    }
    await capture(page, 'home')
    step = 'native model settings'
    await hero.getByRole('button', { name: /模型设置|Model settings/ }).click()
    await dialog.getByRole('button', { name: /添加模型提供商|Add model provider/ }).waitFor()
    await capture(page, 'providers')

    step = 'integrated science settings'
    await dialog.getByRole('button', { name: '科学计算', exact: true }).click()
    assert.equal(await interval.inputValue(), '15')
    await interval.fill('4')
    await science.getByRole('alert').waitFor()
    assert.equal(await interval.getAttribute('aria-invalid'), 'true')
    await interval.fill('37')
    const [saved] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/aimlab/settings' && response.request().method() === 'POST'),
      interval.press('Enter'),
    ])
    assert.equal(saved.status(), 200)
    assert.equal((await saved.json()).settings.pollIntervalSec, 37)
    await science.getByText('已保存', { exact: true }).waitFor()
    assert.equal(await interval.getAttribute('aria-invalid'), 'false')
    await interval.blur()
    await capture(page, 'science')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    console.log('PASS · product identity, sandbox, native providers and science settings')

    step = 'scientific workbench'
    await page.getByRole('button', { name: '科学工作台', exact: true }).click()
    const center = page.locator('.aml-center-page')
    const search = center.getByRole('searchbox', { name: '搜索科学手册与工具模板' })
    await search.fill('gpumd')
    await center.locator('.aml-catalog-grid').getByText('gpumd', { exact: true }).waitFor()
    await center.getByRole('button', { name: '重置筛选' }).click()
    assert.ok(await center.locator('.aml-catalog-grid .aml-card').count() >= 7)
    await capture(page, 'workbench')
    await center.getByRole('button', { name: /^作业/ }).click()
    await center.getByText('暂无已提交的作业').waitFor()
    await capture(page, 'jobs')
    await center.getByRole('button', { name: /^连接/ }).click()
    await center.getByText('计算资源与 SSH 连接').waitFor()
    assert.equal(await center.locator('.aml-conn-card').count(), 1)
    await capture(page, 'connections')
    await center.getByRole('button', { name: '科学计算设置' }).click()
    assert.equal(await interval.inputValue(), '37')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    console.log('PASS · manual search, jobs, local resource and workbench shortcut')
    assert.deepEqual(errors, [], 'Uncaught renderer errors')
  } catch (error) {
    if (page && pageWindows.has(page) && !page.isClosed()) await capture(page, 'failure').catch(() => {})
    throw error
  } finally {
    await app.close()
  }
}

export async function runDesktopSmoke(extension) {
  try {
    await visit(false, extension)
    if (!extension) await visit(true)
    console.log('Evidence:', evidence)
  } catch (error) {
    // No authenticated URL, HTML dump, environment or browser logs in CI.
    console.error('FAIL · ' + step + ' · ' + error.message.split('\n')[0].replace(/https?:\/\/\S+/gi, '[url]'))
    process.exitCode = 1
  } finally {
    if (dirname(home) === resolve(tmpdir())) await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (import.meta.main) await runDesktopSmoke()
