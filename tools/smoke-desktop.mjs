import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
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
  /^(PATH|PATHEXT|SystemRoot|SystemDrive|ComSpec|WINDIR|ProgramFiles(?:\(x86\))?|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)))
Object.assign(env, {
  USERPROFILE: home, HOME: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
  TEMP: home, TMP: home, AIMATTERLAB_SMOKE: '1', AIMATTERLAB_USER_DATA: userData,
})
for (const dir of [env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir)
let step = 'launch'

async function capture(page, name) {
  assert.ok(!/token=/i.test(page.url()), 'Unexpected credential in the window URL')
  await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled' })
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
      (url.protocol === 'file:' && /^#(startup|science|renderer|lost)$/.test(url.hash)), { timeout: 120000 })
    const url = new URL(page.url())
    assert.equal(url.protocol, 'http:', 'Desktop launch failed ' + url.hash)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.search, '')
    assert.equal(url.hash, '')
    const window = await app.browserWindow(page)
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
      await extension({ page, dialog, hero, screenshot: name => capture(page, name), phase: label => { step = label } })
      assert.deepEqual(errors, [], 'Uncaught renderer errors')
      return
    }
    if (restart) {
      step = 'persisted settings'
      await hero.getByRole('button', { name: /科学计算设置|Scientific computing/ }).click()
      assert.equal(await interval.inputValue(), '37')
      console.log('PASS · persisted science settings after process restart')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      step = 'session controls'
      await page.locator('.aml-mode-pill').click()
      await page.locator('.aml-mode-pill[aria-pressed="true"]').waitFor()

      console.log('PASS · scientific mode switch')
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
    if (page && !page.isClosed()) await capture(page, 'failure').catch(() => {})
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
