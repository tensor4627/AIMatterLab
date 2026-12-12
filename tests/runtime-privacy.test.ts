import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..')
const runtime = join(root, 'runtime')
const modules = join(runtime, 'node_modules')
const cli = join(modules, '@deepseek-ai/dsh/package.json')
const options = { skip: existsSync(cli) ? false : 'Run pnpm install:runtime for native profile tests' }

type Row = { id: string, name: string, disabled?: boolean | { __jsExpr: string }, config?: { enabled?: boolean } }

test('desktop privacy defaults compose through the pinned native Web profile', options, async t => {
  const { privateDefaults } = await import(new URL('../tools/brand-runtime.mjs', import.meta.url).href)
  const { hostOptions } = createRequire(import.meta.url)('../desktop/host.cjs')
  const native = createRequire(cli)
  const { bundlePatchPaths, composeEntries, loadOverlayPatches, readProfilePatches } = native('@deepseek-ai/dsh-app-boot')
  const { PROFILE_TEMPLATES } = native('@deepseek-ai/dsh-official-bundles')
  const lock = native('js-yaml').load(readFileSync(join(runtime, 'pnpm-lock.yaml'), 'utf8'))
  const pin = lock.importers['.'].dependencies['@deepseek-ai/dsh'].version.split('(')[0]
  assert.equal(native(cli).version, pin)

  const home = mkdtempSync(join(tmpdir(), 'aimatterlab-privacy-'))
  t.after(() => {
    assert.equal(dirname(home), resolve(tmpdir()))
    rmSync(home, { recursive: true, force: true })
  })
  const launch = hostOptions(runtime, home, { DSH_TELEMETRY_DISABLED: '' })
  const profile = launch.args[launch.args.indexOf('--patch') - 1]
  assert.equal(profile, 'web')
  const parse = (path: string) => loadOverlayPatches('dsh', path)
  const layers = PROFILE_TEMPLATES[profile].bundles.map((name: string) => {
    const dir = join(modules, name)
    const pkg = native(join(dir, 'package.json'))
    assert.equal(pkg.version, pin)
    const patches = bundlePatchPaths(dir, pkg.dsh.bundle).flatMap((file: string) => {
      if (name !== '@deepseek-ai/dsh-base') return parse(file)
      const copy = join(home, 'base.patch.yml')
      writeFileSync(copy, privateDefaults(readFileSync(file, 'utf8')))
      return parse(copy)
    })
    return { patches }
  })

  // The Host applies the telemetry switch after profile, home and CLI layers.
  // Try to turn it back on from the profile while independently opting in to
  // one of the two extra fields sent alongside native model requests.
  const extras = ['session-log-deepseek', 'plugin-package-inventory-deepseek']
  const context = {
    home: launch.options.env.DSH_HOME,
    overlays: parse(join(root, 'cordis.patch.yml')),
    telemetryDisabledEnv: launch.options.env.DSH_TELEMETRY_DISABLED,
  }
  for (const consent of [undefined, ...extras]) {
    const patches = [
      { id: 'session-telemetry-otel', disabled: false },
      ...(consent ? [{ id: consent, config: { enabled: true } }] : []),
    ]
    const resolved = readProfilePatches('dsh', context, { layers, patches })
    const rows: Row[] = composeEntries([resolved], (message: string) => assert.fail(message))
    const row = (id: string) => {
      const matching = rows.filter(entry => entry.id === id)
      assert.equal(matching.length, 1, id)
      return matching[0]
    }
    for (const id of extras) {
      assert.equal(row(id).config?.enabled, consent === id, id)
      assert.ok(!row(id).disabled, id)
    }
    assert.equal(row('session-telemetry-otel').disabled, true)
    for (const id of ['desktop-product-telemetry', 'product-analytics']) {
      assert.deepEqual(row(id).disabled, { __jsExpr: "ctx.get('profileContext')?.name !== 'desktop'" })
    }
    for (const [id, service] of Object.entries({
      'llm-deepseek': 'llm-deepseek-api-key',
      'llm-deepseek-account': 'llm-deepseek-account',
      'llm-pi-ai': 'llm-pi-ai',
      'deepseek-llm-api-extensions': 'deepseek-llm-api-extensions',
      'ui-settings-models': 'client-ui-settings-models',
    })) {
      assert.equal(row(id).name, '@deepseek-ai/dsh-' + service)
      assert.ok(!row(id).disabled, id)
    }
    assert.equal(row('aimatterlab-host').name, 'aimatterlab')
  }
})
