import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runDesktopSmoke } from './smoke-desktop.mjs'

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const next = version.replace(/\d+$/, n => String(Number(n) + 1))
const release = 'https://github.com/tensor4627/AIMatterLab/releases/tag/dsh-full-v' + next

// Exercise the native menu, preload, IPC, release selection and DSH settings
// slots. Only the isolated test process replaces the external I/O boundaries.
await runDesktopSmoke(async ({ app, page, dialog, screenshot, phase }) => {
  phase('isolated updater session')
  const mock = await app.evaluateHandle(({ session, shell, Menu }, candidate) => {
    const updater = session.fromPartition('electron-updater')
    const calls = []
    const opened = []
    let scenario = 'current'
    const github = async (url, options) => {
      calls.push(scenario)
      if (url !== 'https://api.github.com/repos/tensor4627/AIMatterLab/releases?per_page=100&page=1' ||
          options.method !== 'GET' || options.credentials !== 'omit' || options.redirect !== 'error') {
        throw Error('Unexpected update query')
      }
      if (scenario === 'failure') return { ok: false, status: 503 }
      const rows = [{ tag_name: 'v999.0.0', draft: false, prerelease: false }]
      if (scenario === 'new') rows.push({
        tag_name: 'dsh-full-v' + candidate, draft: false, prerelease: false,
        html_url: 'https://example.invalid/untrusted',
        assets: [
          { name: 'latest.yml', state: 'uploaded' },
          {
            name: 'AIMatterLab-Full-' + candidate + '-win-x64-unsigned-setup.exe', state: 'uploaded',
            size: 1024 ** 2, digest: 'sha256:' + '3'.repeat(64),
          },
        ],
      })
      return { ok: true, json: async () => rows }
    }
    const openedOnce = Promise.withResolvers()
    const open = async url => { opened.push(url); openedOnce.resolve() }
    updater.webRequest.onBeforeRequest((_request, respond) => respond({ cancel: true }))
    updater.fetch = github
    shell.openExternal = open
    if (session.fromPartition('electron-updater').fetch !== github || shell.openExternal !== open) {
      throw Error('Cannot isolate updater calls')
    }
    const help = Menu.getApplicationMenu().items.find(item => item.label.startsWith('帮助'))
    const check = help?.submenu.items.find(item => item.label === '检查更新…')
    if (!check) throw Error('Missing update menu item')
    return {
      scenario(name) { scenario = name },
      menuCheck() { check.click() },
      onOpen() {
        return Promise.race([openedOnce.promise, new Promise((_, reject) =>
          setTimeout(() => reject(Error('No native release request')), 5000).unref())])
      },
      read() { return { calls, opened } },
    }
  }, next)
  const row = dialog.locator('[data-aml-updates]')
  const indicator = page.locator('[data-aml-update-indicator]')
  const wait = name => dialog.locator('[data-aml-update-phase="' + name + '"]').waitFor()
  const close = async () => {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
  const state = await page.evaluate(() => window.aimatterlabUpdates.getState())
  assert.equal(state.manualOnly, true, 'Run this smoke only against the dev or unpacked application')
  assert.equal(state.currentVersion, version)
  assert.equal(state.phase, 'idle')
  assert.equal(await indicator.count(), 0)

  phase('Help menu opens native General settings and checks Full releases')
  // The native shell finishes its first-run step before enabling the editor.
  await page.locator('[data-composer-card] [contenteditable="true"]').waitFor()
  // Start from a non-General selection so merely reopening the last section
  // cannot satisfy the menu navigation check.
  await page.locator('.aml-quick-settings').click()
  await dialog.locator('nav').getByRole('button', { name: '科学计算', exact: true }).click()
  await dialog.locator('[data-aml-settings="science"]').waitFor()
  await close()
  await mock.evaluate(api => api.menuCheck())
  await wait('unavailable')
  assert.ok((await row.innerText()).includes('AIMatterLab ' + version))
  await row.getByText('已是最新版本', { exact: true }).waitFor()
  await screenshot('update-current')

  phase('failed check and retry')
  await mock.evaluate(api => api.scenario('failure'))
  await row.getByRole('button', { name: '检查更新' }).click()
  await wait('error')
  await row.getByText(/无法检查更新/).waitFor()
  await screenshot('update-error')
  await mock.evaluate(api => api.scenario('new'))
  await row.getByRole('button', { name: '重试更新' }).click()
  await wait('available')
  assert.ok((await row.innerText()).includes(next))
  await close()

  phase('sidebar update indicator opens the release controls')
  await indicator.click()
  await wait('available')
  assert.equal(await row.locator('a, [data-aml-update-action="install"]').count(), 0)
  const open = row.getByRole('button', { name: '打开发布页', exact: true })
  await open.waitFor()
  await screenshot('update-available')
  assert.deepEqual(await mock.evaluate(api => api.read()), { calls: ['current', 'failure', 'new'], opened: [] })
  await open.click()
  await mock.evaluate(api => api.onOpen())
  await open.waitFor()
  assert.deepEqual(await mock.evaluate(api => api.read()), { calls: ['current', 'failure', 'new'], opened: [release] })
  await close()

  phase('sidebar status clears on a later check')
  await mock.evaluate(api => { api.scenario('current'); api.menuCheck() })
  await wait('unavailable')
  await indicator.waitFor({ state: 'hidden' })
  await mock.dispose()
  console.log('PASS · native Help, General settings, retry, sidebar and manual Full release ' + next)
})
