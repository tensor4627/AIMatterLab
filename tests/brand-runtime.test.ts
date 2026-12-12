import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const source = join(import.meta.dirname, '../runtime/node_modules/@deepseek-ai')
const installed = existsSync(join(source, 'dsh-web-app/package.json'))
const runtimeUrl = new URL('../tools/brand-runtime.mjs', import.meta.url).href

function fixture() {
  const modulesDir = mkdtempSync(join(tmpdir(), 'aimatterlab-brand-'))
  const path = (name: string) => join(modulesDir, '@deepseek-ai/dsh-' + name)
  const read = (name: string) => readFileSync(path(name), 'utf8')
  for (const name of [
    'session-log-export/lib/client.js', 'session-log-export/lib/index.js',
    'base/cordis.patch.yml', 'client-ui-settings-session-log/lib/client.js',
    'web-app/package.json', 'web-app/cordis.patch.yml',
    ...['standard', 'cordis', 'ptc'].map(id => 'web-app/presets/' + id + '.patch.yml'),
    ...['index.html', 'manifest.webmanifest', 'favicon.svg', 'favicon-dark.svg', 'apple-touch-icon.png', 'icon-192.png',
      'icon-512.png', 'icon-maskable-512.png'].map(file => 'web-frontend/dist/' + file),
    'client-locale/lib/client.js', 'client-ui-settings-account/lib/index.js',
    ...['layout', 'conversation', 'settings-general', 'settings-account', 'settings-models', 'sidebar-documentpreview',
      'sidebar-browser', 'model-selection', 'plugin-manager', 'entry-customization', 'agent-preset', 'chat',
      'creation-recommendations', 'plugin-recommendations', 'plugin-market']
      .map(id => 'client-ui-' + id + '/lib/client.js'),
  ]) {
    mkdirSync(dirname(path(name)), { recursive: true })
    copyFileSync(join(source, 'dsh-' + name), path(name))
  }
  return { modulesDir, read, path }
}

const opts = { skip: installed ? false : 'Run pnpm install:runtime for pinned UI integration tests' }

test('the staged desktop uses native provider settings and AIMatterLab artwork and navigation', opts, async t => {
  const { brandRuntime } = await import(runtimeUrl)
  const { modulesDir, read, path } = fixture()
  t.after(() => rmSync(modulesDir, { recursive: true, force: true }))
  await brandRuntime({ modulesDir, version: '0.1.16' })
  for (const file of ['client.js', 'index.js']) {
    assert.match(read('session-log-export/lib/' + file), /return `aimatterlab-session-/)
  }
  assert.match(read('web-frontend/dist/index.html'), /<title>AIMatterLab<\/title>/)
  assert.equal(JSON.parse(read('web-frontend/dist/manifest.webmanifest')).name, 'AIMatterLab')
  assert.deepEqual(readFileSync(path('web-frontend/dist/icon-512.png')), readFileSync(join(import.meta.dirname, '../assets/icon-512.png')))
  assert.doesNotMatch(read('web-app/cordis.patch.yml'), /- id: ui-(?:brand-official|message-feedback)/)
  assert.doesNotMatch(read('web-app/cordis.patch.yml'), /harness-dev-context/)
  assert.match(read('web-app/cordis.patch.yml'), /- id: system-prompt/)
  assert.match(read('web-app/cordis.patch.yml'), /- id: ui-settings-models/)
  const persona = 'You are AIMatterLab, a scientific computing and coding assistant powered by the {{model}} model.'
  assert.ok(read('web-app/cordis.patch.yml').includes(persona))
  for (const id of ['standard', 'cordis', 'ptc']) {
    const preset = 'web-app/presets/' + id + '.patch.yml'
    const original = readFileSync(join(source, 'dsh-' + preset), 'utf8')
    assert.equal(read(preset), original.replace('You are a coding agent powered by the {{model}} model.', persona))
  }
  assert.match(read('client-ui-conversation/lib/client.js'), /renderSlot\("conversation.hero.brand.mark"/)
  assert.match(read('client-ui-settings-general/lib/client.js'), /shellInstance.actions.openSection\(event.detail\)/)
  assert.match(read('client-ui-settings-general/lib/client.js'), /AIMatterLab 0\.1\.16/)
  const general = read('client-ui-settings-general/lib/client.js')
  assert.ok(general.includes('onboardingSteps.find((step) => step.id === requestedOnboarding)'))
  assert.ok(general.includes('step.id !== "deepseek-official" && !completedOnboarding.has(step.id)'))
  const models = read('client-ui-settings-models/lib/client.js')
  assert.match(models, /name: "settings.section",\s*id: "models"/)
  assert.match(models, /id: "deepseek-official"/)
  assert.match(models, /automatic: false/)
  assert.doesNotMatch(models, /id: "welcome-notice"|DeepSeek Harness/)
  const account = read('client-ui-settings-account/lib/client.js')
  assert.match(account, /github\.com\/tensor4627\/AIMatterLab\/issues/)
  assert.doesNotMatch(account, /feishu\.cn|prefill_device_info|DeepSeek Harness/)
  assert.match(account, /name: "settings.models.sign-in"/)
})

test('a changed native client aborts staging before any brand edits are applied', opts, async t => {
  const { brandRuntime } = await import(runtimeUrl)
  const { modulesDir, read, path } = fixture()
  t.after(() => rmSync(modulesDir, { recursive: true, force: true }))
  const original = read('web-frontend/dist/index.html')
  writeFileSync(path('client-ui-settings-general/lib/client.js'), '// changed upstream contract')
  await assert.rejects(brandRuntime({ modulesDir, version: '0.1.16' }), /DSH client changed/)
  assert.equal(read('web-frontend/dist/index.html'), original)
})


test('extra session and inventory fields are opt-in and version-checked', opts, async t => {
  const { brandRuntime } = await import(runtimeUrl)
  const { modulesDir, read, path } = fixture()
  t.after(() => rmSync(modulesDir, { recursive: true, force: true }))
  const profile = 'base/cordis.patch.yml'
  const original = read(profile)
  writeFileSync(path(profile), original.replace('id: session-log-deepseek', 'id: changed-upstream'))
  await assert.rejects(brandRuntime({ modulesDir, version: '0.1.16' }), /DSH client changed/)
  writeFileSync(path(profile), original)
  await brandRuntime({ modulesDir, version: '0.1.16' })
  let expected = original
  for (const name of ['session-log-deepseek', 'plugin-package-inventory-deepseek']) {
    const anchor = "      name: '@deepseek-ai/dsh-" + name + "'"
    assert.ok(original.includes(anchor))
    expected = expected.replace(anchor, anchor + '\n      config:\n        enabled: false')
  }
  assert.equal(read(profile).replaceAll('\r\n', '\n'), expected.replaceAll('\r\n', '\n'))
  assert.match(read('client-ui-settings-session-log/lib/client.js'), /历史对话、工作区路径和工具结果/)
})
