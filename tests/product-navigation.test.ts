import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'

const source = join(import.meta.dirname, '../runtime/node_modules/@deepseek-ai')
const { configureNavigation } = await import(new URL('../tools/product-navigation.mjs', import.meta.url).href)
const forms = ['subagent', 'agent-loop', 'shell', 'web-search']
const roster = 'web-app/cordis.patch.yml'
const ui = (name: string) => 'client-ui-' + name + '/lib/client.js'

function fixture(t: TestContext) {
  const modulesDir = mkdtempSync(join(tmpdir(), 'aml-navigation-'))
  t.after(() => rmSync(modulesDir, { recursive: true, force: true }))
  const path = (file: string) => join(modulesDir, '@deepseek-ai/dsh-' + file)
  const read = (file: string) => readFileSync(path(file), 'utf8')
  for (const file of [
    'web-app/package.json', roster, ui('entry-customization'), ui('plugin-manager'), ui('conversation'),
    ...forms.map(name => ui('settings-' + name)),
  ]) {
    mkdirSync(dirname(path(file)), { recursive: true })
    copyFileSync(join(source, 'dsh-' + file), path(file))
  }
  return { modulesDir, path, read }
}

test('navigation rejects unreviewed UI versions', async t => {
  const modulesDir = mkdtempSync(join(tmpdir(), 'aml-unsupported-'))
  t.after(() => rmSync(modulesDir, { recursive: true, force: true }))
  const app = join(modulesDir, '@deepseek-ai/dsh-web-app')
  mkdirSync(app, { recursive: true })
  writeFileSync(join(app, 'package.json'), '{"version":"unreviewed"}')
  await assert.rejects(configureNavigation({ modulesDir }), /Unsupported navigation version/)
})

// These build integration tests use only private copies of the pinned client.
if (existsSync(join(source, 'dsh-web-app/package.json'))) {
  test('native settings and collapsed views survive removing external package installation', async t => {
    const { modulesDir, read } = fixture(t)
    await configureNavigation({ modulesDir })
    assert.doesNotMatch(read(roster), /- id: ui-settings-plugin/)
    for (const id of ['ui-plugin-manager', 'ui-agent-preset', 'ui-settings-models', 'plugin-inventory']) {
      assert.ok(read(roster).includes('- id: ' + id))
    }
    const manager = read(ui('plugin-manager'))
    assert.match(manager, /ctx\.provide\("pluginChanges"/)
    assert.doesNotMatch(manager, /ctx\.slots\.inject\("(?:main|sidebar\.panellist)"|ctx\.reflect\.provide\("pluginNavigation"/)
    const more = read(ui('entry-customization'))
    assert.doesNotMatch(more, /browsePlugins\(|createPlugin\(|sidebar\.panellist\.actions|sidebar\.right\.tab\.guide\.actions/)
    assert.match(more, /onOpen\(entry\.id\)/)
    assert.match(more, /name: "conversation.session.header.views.actions"/)
    assert.match(read(ui('conversation')), /hasEntryActions && moreTabs\.length > 0/)
    for (const name of forms) {
      const code = read(ui('settings-' + name))
      assert.match(code, /ctx\.configForms\.whileServed/)
      assert.match(code, /ctx\.slots\.inject\("settings.section"/)
      assert.match(code, /name: "settings.section"/)
      assert.match(code, /onSave: props.save/)
    }
  })

  test('navigation contract drift rejects the entire patch before any writes', async t => {
    const { modulesDir, read, path } = fixture(t)
    const original = read(roster)
    writeFileSync(path(ui('settings-web-search')), '/* changed */')
    await assert.rejects(configureNavigation({ modulesDir }), /Unexpected navigation contract/)
    assert.equal(read(roster), original)
  })
}
