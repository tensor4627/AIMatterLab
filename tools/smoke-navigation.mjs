import assert from 'node:assert/strict'
import { runDesktopSmoke } from './smoke-desktop.mjs'

// Use Chromium to resolve computed colors (including color-mix and alpha) and
// compare text against the stacked background colors. Screenshots cover artwork.
async function checkDarkText(root, fields) {
  const samples = await root.evaluate((panel, selectors) => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    function paint(color) {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
    }
    function luminance() {
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
        const s = channel / 255
        return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4
      })
      return .2126 * r + .7152 * g + .0722 * b
    }
    return selectors.map(selector => {
      const node = panel.querySelector(selector)
      if (!node?.checkVisibility()) throw Error('Missing dark theme element ' + selector)
      const layers = []
      for (let el = node; el; el = el.parentElement) layers.unshift(getComputedStyle(el).backgroundColor)
      paint('white')
      layers.forEach(paint)
      const bg = luminance()
      paint(getComputedStyle(node).color)
      return { selector, bg, contrast: (luminance() + .05) / (bg + .05) }
    })
  }, fields)
  for (const { selector, bg, contrast } of samples) {
    assert.ok(bg < .2 && contrast >= 4.5, 'Expected light text on dark background for ' + selector + ', contrast ' + contrast)
  }
  console.log('PASS · dark theme minimum text contrast', Math.min(...samples.map(s => s.contrast)).toFixed(2))
}

await runDesktopSmoke(async ({ page, dialog, hero, phase, screenshot }) => {
  const initialSize = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  const capture = name => screenshot('nav-' + name)
  phase('navigation without a plugin store')
  const sidebar = page.locator('[data-slot="sidebar"]')
  await sidebar.getByRole('button', { name: '科学工作台', exact: true }).waitFor()
  assert.equal(await sidebar.getByRole('button', { name: /插件|Plugins/i }).count(), 0)
  await capture('home')
  await hero.getByRole('button', { name: /科学计算设置|Scientific computing/ }).click()
  await dialog.locator('[data-aml-settings="science"]').waitFor()
  await capture('science')
  const nav = dialog.locator('nav')
  console.log('Settings', await nav.getByRole('button').allTextContents())
  assert.equal(await nav.getByRole('button', { name: /插件|Plugins/i }).count(), 0)
  phase('extra session log sharing is opt-in')
  const general = nav.getByRole('button', { name: '通用设置', exact: true })
  // The unchecked placeholder is also rendered during loading. Wait for a
  // writable host value before checking the default or changing the preference.
  const upload = checked => dialog.getByRole('switch', {
    name: '向 DeepSeek 官方 API 额外发送会话日志', exact: true, disabled: false, checked,
  })
  async function checkUpload(expected) {
    phase('read persisted session log preference ' + expected)
    await general.click()
    await upload().waitFor()
    assert.equal(await upload().getAttribute('aria-checked'), String(expected))
  }
  await checkUpload(false)
  await upload().scrollIntoViewIfNeeded()
  await capture('privacy-default')
  // This temporary home has no provider credentials. No session is started.
  async function setUpload(value) {
    phase('save session log preference ' + value)
    const failed = page.getByText('无法保存设置', { exact: true })
    await upload(!value).click()
    await upload(value).or(failed).first().waitFor()
    assert.ok(!await failed.isVisible(), 'The native profile rejected the session log preference')
    await upload(value).waitFor()
  }
  await setUpload(true)
  await page.reload()
  await hero.getByRole('button', { name: /科学计算设置|Scientific computing/ }).click()
  await checkUpload(true)
  await setUpload(false)
  // Slightly smaller than the minimum supported outer window, accounting for
  // title and border chrome. Long help text should wrap, not scroll sideways.
  await page.setViewportSize({ width: 820, height: 540 })
  assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [820, 540])
  for (const [name, field] of [
    ['子智能体', 'subagent-depth'], ['Agent 循环', 'agent-loop-parallel'],
    ['终端', 'shell-timeout'], ['网页搜索', 'web-search-key'],
  ]) {
    phase('native form ' + name)
    await nav.getByRole('button', { name, exact: true }).click()
    await dialog.locator('#plugin-config-' + field).waitFor()
    const overflow = await dialog.evaluate(element => {
      const nodes = [element, ...element.querySelectorAll('nav, p, label, section, form, div')]
      return nodes.filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
        .map(node => node.tagName + '.' + node.className)
    })
    assert.deepEqual(overflow, [], 'Unexpected horizontal overflow in ' + name)
    await capture(field)
    if (field === 'web-search-key') {
      const save = dialog.getByRole('button', { name: '保存', exact: true })
      await save.scrollIntoViewIfNeeded()
      const reachable = await save.evaluate(node => {
        const box = node.getBoundingClientRect()
        return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      })
      assert.ok(reachable, 'Long search hints must not obscure the Save button')
      await capture('search-actions')
    }
  }
  phase('save the native command timeout in the temporary profile')
  const timeout = dialog.locator('#plugin-config-shell-timeout')
  await nav.getByRole('button', { name: '终端', exact: true }).click()
  await timeout.fill('121000')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await dialog.locator('button:disabled').filter({ hasText: /^保存$/ }).waitFor()
  await page.reload()
  await hero.getByRole('button', { name: /科学计算设置|Scientific computing/ }).click()
  await nav.getByRole('button', { name: '终端', exact: true }).click()
  assert.equal(await timeout.inputValue(), '121000')
  await capture('shell-saved')
  console.log('PASS · native terminal settings survived a client reload')
  await checkUpload(false)
  await upload().scrollIntoViewIfNeeded()
  await capture('privacy-restored')
  console.log('PASS · session log sharing defaults off and both changes survive reload')
  phase('models and agent presets')
  await nav.getByRole('button', { name: '模型', exact: true }).click()
  await dialog.getByRole('button', { name: '添加模型提供商' }).waitFor()
  await nav.getByRole('button', { name: 'Agent 预设', exact: true }).click()
  await capture('presets')
  phase('dark theme through the native appearance settings')
  await page.setViewportSize(initialSize)
  await general.click()
  const theme = name => dialog.getByRole('button', { name, exact: true })
  await theme('浅色').click()
  await page.locator('body:not([data-ds-dark-theme])').waitFor()
  await theme('深色').click()
  await page.locator('body[data-ds-dark-theme]').waitFor()
  assert.equal(await theme('深色').getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await capture('home-dark')
  await checkDarkText(hero, ['.aml-wordmark', '.aml-wordmark > span', 'h1', 'p', '.aml-home-link'])
  await hero.getByRole('button', { name: /科学计算设置|Scientific computing/ }).click()
  const science = dialog.locator('[data-aml-settings="science"]')
  await science.getByRole('spinbutton').waitFor()
  await capture('science-dark')
  await checkDarkText(science, ['h2', 'h3', 'label', 'select', 'input[type="number"]', '#aml-interval-hint', '.aml-btn-link'])
  await general.click()
  await theme('跟随系统').click()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await sidebar.getByRole('button', { name: '科学工作台', exact: true }).click()
  await page.locator('.aml-catalog-grid').waitFor()
  await capture('workbench')
  console.log('PASS · native forms, presets and workbench available without plugin installation controls')
})
