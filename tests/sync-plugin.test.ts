import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../tools/sync-plugin.mjs', import.meta.url))

// The CLI runs from the real source file but Git only sees a fresh, remote-less
// repository. No inherited Git index, worktree, credentials or hooks are used.
function repo(t: TestContext, conflict = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'aimatterlab-sync-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name]
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'unused'), GIT_CEILING_DIRECTORIES: dirname(cwd),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', CI: 'false',
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, windowsHide: true, encoding: 'utf8' }).trim()
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text + '\n')
  }
  const read = (path: string) => readFileSync(join(cwd, path), 'utf8').trim()
  const commit = (message: string) => {
    git('add', '-A')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  const run = (tag: string, mode: 'preview' | 'apply' | 'object' | 'both' = 'preview', fail?: RegExp) => {
    const flags = { preview: [], apply: ['--apply'], object: ['--object-only'], both: ['--apply', '--object-only'] }
    const result = spawnSync(process.execPath, [script, '--tag', tag, ...flags[mode]], {
      cwd, env, encoding: 'utf8', windowsHide: true,
    })
    if (result.error) throw result.error
    if (fail) {
      assert.equal(result.status, 1, result.stdout)
      assert.equal(result.stdout, '')
      assert.match(JSON.parse(result.stderr).error, fail)
      return
    }
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    return JSON.parse(result.stdout)
  }
  const plugin = { name: 'aimatterlab', version: '0.1.16', scripts: { build: 'plugin' } }
  const desktop = { ...plugin, version: '0.1.17', scripts: { build: 'full' }, devDependencies: { electron: '44' } }
  git('init', '-q', '-b', 'dsh-plugin', '--template=')
  assert.equal(git('rev-parse', '--git-dir'), '.git')
  write('package.json', JSON.stringify(plugin))
  write('README.md', 'plugin docs')
  write('tools/pack-release.mjs', 'plugin packaging')
  write('src/shared.ts', 'base')
  git('update-ref', 'refs/remotes/origin/dsh-plugin', commit('initial plugin'))
  git('tag', 'dsh-v0.1.16')
  git('switch', '-qc', 'dsh-full')
  write('package.json', JSON.stringify(desktop))
  write('README.md', 'Full docs')
  write('tools/pack-release.mjs', 'Full packaging')
  write('desktop/main.cjs', 'desktop')
  write('.gitignore', 'ignored.txt')
  if (conflict) write('src/shared.ts', 'local code')
  const base = commit('Full release')
  git('update-ref', 'refs/remotes/origin/dsh-full', base)
  git('update-ref', 'refs/remotes/origin/main', base)
  function release(version: string, extra: Record<string, unknown> = {}) {
    git('switch', '-q', 'dsh-plugin')
    write('package.json', JSON.stringify({ ...plugin, version, ...extra }))
    write('README.md', 'plugin docs ' + version)
    write('tools/pack-release.mjs', 'plugin packaging ' + version)
    write('src/shared.ts', 'incoming ' + version)
    const head = commit('plugin ' + version)
    git('tag', '-a', 'dsh-v' + version, '-m', version)
    git('update-ref', 'refs/remotes/origin/dsh-plugin', head)
    git('switch', '-q', 'dsh-full')
    return head
  }
  return { cwd, base, desktop, git, write, read, run, release, env }
}

test('plugin sync skips integrated releases, previews without writing and makes a two-parent local Full candidate', t => {
  const { cwd, base, desktop, git, read, run, release } = repo(t)
  const skip = run('dsh-v0.1.16', 'apply')
  assert.equal(skip.changed, false)
  assert.equal(skip.commit, base)
  assert.equal(skip.tag, 'dsh-full-v0.1.17')
  const plugin = release('0.1.17')
  const objects = git('count-objects', '-v')
  const preview = run('dsh-v0.1.17')
  assert.equal(preview.changed, true)
  assert.equal(preview.applied, false)
  assert.equal(preview.commit, null)
  assert.equal(preview.tag, 'dsh-full-v0.1.18')
  assert.equal(git('count-objects', '-v'), objects)
  assert.equal(git('rev-parse', 'HEAD'), base)
  assert.equal(git('status', '--porcelain'), '')

  const index = join(cwd, '.git', 'index')
  const beforeIndex = readFileSync(index)
  const object = run('dsh-v0.1.17', 'object')
  assert.equal(object.objectOnly, true)
  assert.equal(object.applied, false)
  assert.deepEqual(readFileSync(index), beforeIndex)
  assert.equal(git('rev-parse', 'HEAD'), base)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('log', '-1', '--format=%P', object.commit), base + ' ' + plugin)

  const result = run('dsh-v0.1.17', 'apply')
  assert.equal(object.commit, result.commit)
  assert.deepEqual(result, { ...preview, applied: true, commit: git('rev-parse', 'HEAD') })
  assert.equal(git('log', '-1', '--format=%P'), base + ' ' + plugin)
  assert.equal(git('rev-parse', 'origin/dsh-full'), base)
  assert.equal(git('tag', '-l', 'dsh-full-*'), '')
  assert.deepEqual(result.preserved, ['README.md', 'tools/pack-release.mjs'])
  assert.deepEqual(JSON.parse(read('package.json')), { ...desktop, version: '0.1.18' })
  assert.equal(read('src/shared.ts'), 'incoming 0.1.17')
  assert.equal(read('desktop/main.cjs'), 'desktop')
  assert.equal(read('README.md'), 'Full docs')
  assert.equal(read('tools/pack-release.mjs'), 'Full packaging')
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(run('dsh-v0.1.17', 'apply').changed, false)
})

test('plugin sync protects local changes, handles a higher minor and accepts only a precise CI detached checkout', t => {
  const { cwd, base, git, write, read, run, release, env } = repo(t)
  release('0.2.0')
  git('switch', '-q', '--detach', base)
  run('dsh-v0.2.0', 'apply', /dsh-full checkout/)
  env.CI = 'true'
  write('local.txt', 'work in progress')
  write('README.md', 'staged')
  git('add', 'README.md')
  write('README.md', 'unstaged')
  run('dsh-v0.2.0', 'apply', /clean worktree/)
  run('dsh-v0.2.0', 'object', /clean worktree/)
  assert.equal(read('local.txt'), 'work in progress')
  assert.equal(git('show', ':README.md'), 'staged')
  assert.equal(read('README.md'), 'unstaged')
  assert.equal(git('rev-parse', 'HEAD'), base)
  rmSync(join(cwd, 'local.txt'))
  git('restore', '--staged', '--worktree', '--source=HEAD', '--', 'README.md')
  const result = run('dsh-v0.2.0', 'apply')
  assert.equal(result.version, '0.2.0')
  assert.equal(git('rev-parse', 'dsh-full'), base)
  run('dsh-v0.2.0', 'apply', /dsh-full checkout/)
})

test('plugin sync refuses shared-file conflicts without touching the real index or leaving merge state', t => {
  const { base, git, read, run, release } = repo(t, true)
  release('0.1.17')
  run('dsh-v0.1.17', 'apply', /src\/shared\.ts/)
  assert.equal(git('rev-parse', 'HEAD'), base)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('ls-files', '-u'), '')
  assert.equal(read('src/shared.ts'), 'local code')
  assert.equal(read('README.md'), 'Full docs')
  assert.throws(() => git('rev-parse', '--verify', '--quiet', 'MERGE_HEAD'))
})

test('plugin sync rejects spoofed tags, off-branch tags, rollbacks and dependency changes', t => {
  const { base, git, run, release } = repo(t)
  run('dsh-full-v0.1.17', 'apply', /Usage/)
  run('dsh-v0.1.16', 'both', /Usage/)
  git('tag', 'dsh-v0.1.17', base)
  run('dsh-v0.1.17', 'apply', /origin\/dsh-plugin/)
  git('tag', 'dsh-v0.1.19', 'dsh-plugin')
  run('dsh-v0.1.19', 'apply', /package.json/)
  release('0.1.15')
  run('dsh-v0.1.15', 'apply', /advance/)
  release('0.1.18', { dependencies: { added: '1' } })
  run('dsh-v0.1.18', 'apply', /dependencies/)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('rev-parse', 'HEAD'), base)
})
