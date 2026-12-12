import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { Script } from 'node:vm'

function once(source, pattern, replacement) {
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) throw Error('Unexpected navigation contract: ' + pattern)
  return source.replace(pattern, replacement)
}

function profile(source) {
  for (const id of ['ui-settings-plugin-inventory', 'ui-settings-plugins']) {
    const row = new RegExp("^    - id: " + id + "\\r?\\n      name: '@deepseek-ai/dsh-client-" + id + "'\\r?\\n", 'gm')
    source = once(source, row, '')
  }
  return source
}

function manager(source) {
  // Preserve the native change observer, settings transport and controller.
  // Remove both the sidebar entry and its page, including pluginNavigation.
  return once(source, /^\t{4}yield ctx\.slots\.inject\("main", function\* \(\) \{[\s\S]*?^\t{4}\}, PluginsPanelIcon\)\);/gm, '')
}

function moreMenu(source) {
  // The same upstream menu supplies folded session tabs AND extension actions.
  // Retain its native accessible menu items, selection and dismissal handlers.
  source = once(source, /function EntryMenuContent\(\{ entries,[^\n]*\n[\s\S]*?const browsable = usePluginNavigation\(\(present\) => present\);/g,
    'function EntryMenuContent({ entries: moreEntries, onOpen, onDismiss }) {')
  source = once(source, /,(\r?\n)\t{4}browsable && [\s\S]*?children: t\("create"\)\s*\}\)/g, '')
  source = once(source, /const pluginNavigation = [\s\S]*?(?=ctx\.slots\.inject\("conversation\.session\.header\.views\.actions")/g, '')
  source = once(source, /inject: \(\) => injected\("conversation"\)/g, 'inject: () => ({})')
  return once(source, /ctx\.slots\.inject\("sidebar\.right\.tab\.guide\.actions",[\s\S]*?\}, EntryMenuContent\)\);/g, '')
}

// The four native forms already own their state, validation, Save and Discard.
// Give them normal settings sections so removing the inventory loses no controls.
function section(source, order) {
  source = once(source, /ctx\.slots\.inject\("plugins\.item"/g, 'ctx.slots.inject("settings.section"')
  return once(source, /name: "plugins\.item",(\s*id: "[\w-]+",\s*order: )\d+,/g,
    (_full, id) => 'name: "settings.section",' + id + order + ',')
}

export async function configureNavigation({ modulesDir }) {
  const root = await realpath(join(modulesDir, '@deepseek-ai'))
  const metadata = JSON.parse(await readFile(join(root, 'dsh-web-app/package.json'), 'utf8'))
  if (metadata.version !== '0.2.2-rc.1') throw Error('Unsupported navigation version ' + metadata.version)
  const updates = new Map()
  async function stage(path, transform) {
    const file = join(root, path)
    const name = relative(root, await realpath(file))
    const stat = await lstat(file)
    if (isAbsolute(name) || name.startsWith('..' + sep) || !stat.isFile() || stat.nlink !== 1) {
      throw Error('Expected an isolated navigation source: ' + path)
    }
    const patched = transform(await readFile(file, 'utf8'))
    if (path.endsWith('.js')) new Script(patched, { filename: path })
    updates.set(file, patched)
  }
  await stage('dsh-web-app/cordis.patch.yml', profile)
  await stage('dsh-client-ui-plugin-manager/lib/client.js', manager)
  await stage('dsh-client-ui-entry-customization/lib/client.js', moreMenu)
  await stage('dsh-client-ui-conversation/lib/client.js', source =>
    once(source, /hasEntryActions && \(0, react_jsx_runtime\.jsx\)\(ViewsMoreMenu,/g,
      'hasEntryActions && moreTabs.length > 0 && (0, react_jsx_runtime.jsx)(ViewsMoreMenu,'))
  const forms = ['subagent', 'agent-loop', 'shell', 'web-search']
  for (const [index, name] of forms.entries()) {
    await stage('dsh-client-ui-settings-' + name + '/lib/client.js', source => section(source, 30 + index * 10))
  }
  // Only touch the private copies after all expected signatures have matched.
  for (const [file, source] of updates) await writeFile(file, source)
}
