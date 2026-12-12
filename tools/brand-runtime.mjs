import { readFile, writeFile, realpath, lstat } from 'node:fs/promises'
import { join, relative, isAbsolute, sep } from 'node:path'
import { Script } from 'node:vm'

// These anchors belong to the pinned npm build. A release change must be reviewed
// before publishing any partial adaptation. Never edit the pnpm installation.
const upstream = '0.2.2-rc.1'
const product = 'AIMatterLab'
const feedback = 'https://github.com/tensor4627/AIMatterLab/issues'

function replace(text, expression, value, count = 1) {
  let hits = 0
  const result = text.replace(expression, (...args) => {
    hits++
    return typeof value === 'function' ? value(...args) : value
  })
  if (hits !== count) {
    throw new Error('DSH client changed at ' + expression + ', expected ' + count + ' matches, got ' + hits)
  }
  return result
}

function defaultPersona(source) {
  return replace(source, /You are a coding agent powered by the \{\{model\}\} model\./g,
    'You are AIMatterLab, a scientific computing and coding assistant powered by the {{model}} model.')
}

export function privateDefaults(source) {
  // These optional request fields are independent of the OpenTelemetry flag.
  // Keep the native preference writable for an explicit session-log opt-in.
  for (const id of ['session-log-deepseek', 'plugin-package-inventory-deepseek']) {
    const row = new RegExp("^    - id: " + id + "\\r?\\n      name: '@deepseek-ai/dsh-" + id + "'(\\r?\\n)(?=\\r?\\n)", 'gm')
    source = replace(source, row, (match, eol) =>
      match + '      config:' + eol + '        enabled: false' + eol)
  }
  return source
}

function sessionLog(source) {
  source = replace(source, /在使用官方模型 API 时上传 Session Log/g, '向 DeepSeek 官方 API 额外发送会话日志')
  source = replace(source, /帮助改进 DeepSeek 模型与产品/g,
    '开启后，使用 DeepSeek 官方模型时可能一并发送历史对话、工作区路径和工具结果。请先确认这些内容可以共享。')
  source = replace(source, /Upload Session Log when using the official model API/g, 'Send additional session logs to the DeepSeek API')
  return replace(source, /Help improve DeepSeek models and products\./g,
    'When enabled, DeepSeek API requests may include earlier messages, workspace paths and tool results. Check that you can share these before enabling.')
}

function webProfile(source) {
  // Only remove the browser occupants. Keep the registry, model services,
  // settings shell and command transport registered by the native profile.
  // This host is a packaged scientific workspace. The development-only
  // checkout path and browser hot-reload guide have no role in its sessions.
  source = replace(source,
    /^    # Model context for an agent that inspects or extends the harness serving\r?\n(?:    #[^\n]*\n){4}    - id: harness-dev-context\r?\n      name: '@deepseek-ai\/dsh-harness-dev-context'\r?\n/gm, '')
  for (const id of ['ui-brand-official', 'ui-message-feedback']) {
    source = replace(source, new RegExp("^    - id: " + id + "\\r?\\n      name: '@deepseek-ai/dsh-client-" + id + "'\\r?\\n", 'gm'), '')
  }
  return source
}

function conversation(source) {
  // Extend the existing hero slot to own the entire introduction, leaving
  // workspace selection, input, session routing and focus management intact.
  source = replace(source, /function HeroShell\(\{ t, renderSlot, children \}\) \{[\s\S]*?^\t\t\}/gm,
    'function HeroShell({ renderSlot }) { return renderSlot("conversation.hero.brand.mark", { size: 32 }, { fallback: "AIMatterLab" }); }')
  source = replace(source, /"hero\.headline": "[^\n]*",/g, '"hero.headline": "AIMatterLab",', 8)
  source = replace(source, /"hero\.preview": "[^\n]*",/g, '"hero.preview": "",', 8)
  source = replace(source, /"placeholder\.hero": "描述你想要构建的内容[^"\n]*"/g,
    '"placeholder.hero": "描述计算目标，输入 @ 引用文件或会话，输入 / 查看指令"')
  return replace(source, /"placeholder\.hero": "Describe what you want to build[^"\n]*"/g,
    '"placeholder.hero": "Describe your calculation, @ reference files or sessions, / commands"')
}

function models(source) {
  // Provider-specific consent and sign-in remain available via explicit user
  // action. A new workspace does not imply an account or provider preference.
  source = replace(source, /automatic: credentialOnboarding,/g, 'automatic: false,')
  source = replace(source, /if \(!\("dshDesktop" in globalThis\)\) ctx\.slots\.inject\("settings\.onboarding", [\s\S]*?\}, WelcomeNotice\)\);/g, '')
  return replace(source, /"?welcome(?:Body|Title)"?: "[^\n]+",/g,
    entry => entry.slice(0, entry.indexOf(':')) + ': "AIMatterLab",', 16)
}

function settings(source, version) {
  // The disabled automatic sign-in still registers a step for explicit login.
  // Selecting that empty step during startup closes settings opened by Help.
  source = replace(source, /onboardingSteps\.find\(\(step\) => !completedOnboarding\.has\(step\.id\)\)/g,
    'onboardingSteps.find((step) => step.id !== "deepseek-official" && !completedOnboarding.has(step.id))')
  source = replace(source, /function CurrentVersionRow\(\{ t \}\) \{/g, match =>
    match + '\n\t\t\tif (globalThis.aimatterlabUpdates) return null;')
  source = replace(source, /t\("general\.currentVersion", \{ version: "0\.2\.2-rc\.1" \}\)/g,
    't("general.currentVersion", { version: ' + JSON.stringify(product + ' ' + version) + ' })')
  // Reuse the shell's native state and teardown. No synthetic clicks, no
  // standalone settings renderer and no IPC exposed to arbitrary sections.
  source = replace(source, /const shellInstance = shellHandle\.create\(\);/g, (match) => match + '\n' + [
    'const openLabSettings = event => {',
    '  if (event.detail === "general" || event.detail === "models" || event.detail === "aimatterlab") shellInstance.actions.openSection(event.detail);',
    '};',
    'window.addEventListener("aimatterlab:settings", openLabSettings);',
  ].join('\n'))
  return replace(source, /disposeCommand\(\);\s*disposeSlot\(\);/g, match =>
    'window.removeEventListener("aimatterlab:settings", openLabSettings);\n' + match)
}

function contactDestination(source) {
  return replace(source, /https:\/\/[a-z0-9]+\.feishu\.cn\/share\/base\/form\/[^"\n]+/g, feedback)
}

function account(source) {
  source = contactDestination(source)
  source = replace(source, /function contactUrl\(config, context\) \{[\s\S]*?^\t\t\}/gm, '')
  source = replace(source, /contactUs\(\) \{[\s\S]*?^\t\t\t\t\},/gm,
    'contactUs() { window.open(' + JSON.stringify(feedback) + ', "_blank", "noopener,noreferrer"); },')
  source = replace(source, /const desktop = "dshDesktop" in globalThis;/g, 'const desktop = false;')
  // Account, credit and quota messages describe the provider, not a product
  // login. The model provider is never relabelled as AIMatterLab.
  source = replace(source, /("?backToHarness"?: )"([^"\n]*)DeepSeek Harness([^"\n]*)"/g,
    (_, key, before, after) => key + '"' + before + product + after + '"', 8)
  source = replace(source, /("?onboardingBrand"?: )"DeepSeek Harness"/g, (_, key) => key + '"AIMatterLab"', 8)
  source = replace(source, /DeepSeek Harness/g, 'DeepSeek', 56)
  // Keep the native account menu for explicit sign-in and log-out. Provide a
  // direct Settings button even when the account provider occupies the footer.
  return replace(source, /"data-inset": signedIn && wide,\s*children: \[/g, match => match + '\n' + [
    '(0, react_jsx_runtime.jsxs)("button", {',
    '  type: "button", className: "aml-quick-settings", "aria-label": t("settings"), title: t("settings"), "data-wide": wide, onClick: () => openSettings(),',
    '  children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconSettingsOutlineMedium, { size: 16 }), wide && t("settings")]',
    '}),',
  ].join('\n'))
}

function relabel(source) {
  // Limit replacement to UI copy. Package IDs, schema keys, environment
  // variables, endpoint addresses and native version constraints stay intact.
  return source.replace(/^([ \t]*(?:"?[\w.-]+"?: )?)"([^"\n]*)"([,]?)$/gm, (row, key, text, comma) => {
    if (!/\bDSH\b|DeepSeek Harness/.test(text)) return row
    const label = text.replaceAll('DeepSeek Harness', product)
      .replace(/\bDSH\b/g, /\{runtime\}/.test(text)
        ? (/[\u4e00-\u9fff]/.test(text) ? 'AIMatterLab 运行时' : 'AIMatterLab runtime') : product)
    return key + '"' + label + '"' + comma
  })
}

export async function brandRuntime({ modulesDir, version }) {
  if (!/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(version)) throw new Error('Invalid AIMatterLab version')
  const root = await realpath(join(modulesDir, '@deepseek-ai'))
  const pending = new Map()

  async function stage(path, build) {
    const file = join(root, 'dsh-' + path)
    const name = relative(root, await realpath(file))
    const stat = await lstat(file)
    if (name.startsWith('..' + sep) || isAbsolute(name) || !stat.isFile() || stat.nlink !== 1) {
      throw new Error('AIMatterLab requires an isolated runtime copy: ' + file)
    }
    const patched = await build((await readFile(file)).toString('utf8'))
    if (path.endsWith('/client.js')) new Script(patched, { filename: path })
    pending.set(file, patched)
  }
  const meta = JSON.parse(await readFile(join(root, 'dsh-web-app/package.json'), 'utf8'))
  if (meta.version !== upstream) throw new Error('Unsupported DSH web build ' + meta.version)
  await stage('base/cordis.patch.yml', privateDefaults)
  await stage('client-ui-settings-session-log/lib/client.js', sessionLog)
  for (const file of ['client.js', 'index.js']) {
    await stage('session-log-export/lib/' + file, text =>
      replace(text, /return `dsh-session-/g, 'return `aimatterlab-session-'))
  }
  await stage('web-app/cordis.patch.yml', source => defaultPersona(webProfile(source)))
  for (const name of ['standard', 'cordis', 'ptc']) {
    await stage('web-app/presets/' + name + '.patch.yml', defaultPersona)
  }
  await stage('web-frontend/dist/index.html', text => replace(
    replace(text, /<title>DeepSeek Harness<\/title>/g, '<title>AIMatterLab</title>'),
    /name="apple-mobile-web-app-title" content="DSH"/g, 'name="apple-mobile-web-app-title" content="AIMatterLab"',
  ))
  await stage('web-frontend/dist/manifest.webmanifest', text => {
    const manifest = JSON.parse(text)
    if (manifest.name !== 'DeepSeek Harness' || manifest.short_name !== 'DSH') throw new Error('DSH web manifest changed')
    return JSON.stringify({ ...manifest, name: product, short_name: product, theme_color: '#6743a0' }, null, 2) + '\n'
  })
  for (const [target, artwork] of Object.entries({
    'apple-touch-icon.png': 'icon-180.png',
    'favicon-dark.svg': 'aimatterlab.svg',
    'favicon.svg': 'aimatterlab.svg',
    'icon-192.png': 'icon-192.png',
    'icon-512.png': 'icon-512.png',
    'icon-maskable-512.png': 'icon-512.png',
  })) {
    await stage('web-frontend/dist/' + target, () => readFile(join(import.meta.dirname, '../assets/', artwork)))
  }
  await stage('client-locale/lib/client.js', text => replace(text, /"brand\.localBuild": "[^"]+"/g, '"brand.localBuild": "AIMatterLab"', 8))
  await stage('client-ui-settings-account/lib/index.js', contactDestination)
  const modules = {
    layout: text => replace(text, /const productTitle = "DeepSeek Harness";/g, 'const productTitle = "AIMatterLab";'),
    conversation,
    'settings-general': text => settings(text, version),
    'settings-models': models,
    'settings-account': account,
    'sidebar-documentpreview': relabel,
    'sidebar-browser': relabel,
    'model-selection': relabel,
    'plugin-manager': relabel,
    'creation-recommendations': relabel,
    'plugin-recommendations': relabel,
    'plugin-market': relabel,
    'entry-customization': relabel,
    'agent-preset': relabel,
    chat: relabel,
  }
  for (const [name, transform] of Object.entries(modules)) {
    await stage('client-ui-' + name + '/lib/client.js', text => {
      const result = transform === relabel ? relabel(text) : relabel(transform(text))
      if (result === text || result.includes('DeepSeek Harness')) throw new Error('Unexpected client copy in ' + name)
      return result
    })
  }
  for (const [file, data] of pending) await writeFile(file, data)
}
