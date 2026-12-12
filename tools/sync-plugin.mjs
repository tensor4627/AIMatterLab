#!/usr/bin/env node
// Run in a full-history checkout. This command never fetches, creates a tag or pushes.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const fullRef = 'refs/remotes/origin/dsh-full'
const pluginRef = 'refs/remotes/origin/dsh-plugin'
const fullFiles = new Set([
  'README.md', 'CHANGELOG.md', 'CONSTRUCTION.md', 'SPEC.md', 'docs/DEVELOPMENT.md',
  'tools/pack-release.mjs',
])
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function git(args, { env, input, allowOne = false } = {}) {
  const result = spawnSync('git', args, {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', ...env },
    encoding: 'utf8', windowsHide: true, input, maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !(allowOne && result.status === 1)) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || 'git ' + args[0] + ' failed')
  }
  return result
}

const read = (...args) => git(args).stdout.trim()
const commit = ref => read('rev-parse', '--verify', ref + '^{commit}')
const ancestor = (a, b) => git(['merge-base', '--is-ancestor', a, b], { allowOne: true }).status === 0
const manifest = ref => JSON.parse(read('show', ref + ':package.json'))

function parts(version) {
  const numbers = String(version).split('.').map(Number)
  if (typeof version !== 'string' || !versionPattern.test(version) || !numbers.every(Number.isSafeInteger)) {
    throw new Error('Expected a stable x.y.z version, received ' + version)
  }
  return numbers
}

function compare(a, b) {
  const x = parts(a)
  const y = parts(b)
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

function assertCheckout(base, full) {
  const branch = read('rev-parse', '--abbrev-ref', 'HEAD')
  const detached = branch === 'HEAD' && process.env.CI === 'true' && base === full
  if (commit('HEAD') !== base || (branch !== 'dsh-full' && !detached) || !ancestor(full, base)) {
    throw new Error('Expected a current dsh-full checkout or CI detached at origin/dsh-full')
  }
  const gitDir = read('rev-parse', '--absolute-git-dir')
  const inProgress = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']
  if (inProgress.some(path => existsSync(join(gitDir, path))) || read('status', '--porcelain=v1', '-z', '--untracked-files=all')) {
    throw new Error('A clean worktree and index with no unfinished Git operations are required')
  }
}

// A plugin release must not silently replace the desktop dependency graph, packaging
// or DSH registration. Changes to those contracts need a reviewed integration first.
function policy(fork, pluginCommit, nextPlugin) {
  const previousPlugin = manifest(fork)
  if (compare(nextPlugin.version, previousPlugin.version) <= 0) {
    throw new Error('Plugin version must advance beyond ' + previousPlugin.version)
  }
  const keys = new Set([...Object.keys(previousPlugin), ...Object.keys(nextPlugin)])
  const changed = [...keys].filter(key => key !== 'version' && !isDeepStrictEqual(previousPlugin[key], nextPlugin[key]))
  if (changed.length) throw new Error('Review plugin package.json changes manually: ' + changed.join(', '))
  const entries = git(['diff', '--name-status', '--no-renames', '-z', fork, pluginCommit]).stdout.split('\0')
  const preserved = []
  for (let i = 0; i < entries.length - 1; i += 2) {
    const [status, path] = [entries[i], entries[i + 1]]
    if (fullFiles.has(path)) {
      if (status !== 'M') throw new Error('Review Full file replacement manually: ' + path)
      preserved.push(path)
    } else if (/^(?:\.github\/|desktop\/|runtime\/|\.npmrc$|pnpm-workspace\.yaml$|pnpm-lock\.yaml$|package-lock\.json$|yarn\.lock$)/i.test(path)) {
      throw new Error('Review desktop or dependency changes manually: ' + path)
    } else if (path === 'package.json' && status !== 'M') {
      throw new Error('Unexpected package.json replacement')
    }
  }
  return preserved
}

function candidate(plan, pkg, writeObjects) {
  const { base, pluginCommit, preserved, version, pluginTag, tag } = plan
  const temp = mkdtempSync(join(tmpdir(), 'aimatterlab-sync-'))
  try {
    // The real index is never involved in conflict resolution. Even the loose
    // objects from a preview live outside the repository.
    const env = { GIT_INDEX_FILE: join(temp, 'index') }
    if (!writeObjects) {
      env.GIT_OBJECT_DIRECTORY = join(temp, 'objects')
      mkdirSync(env.GIT_OBJECT_DIRECTORY)
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = read('rev-parse', '--path-format=absolute', '--git-path', 'objects')
    }
    const run = (args, input) => git(args, { env, input }).stdout.trim()
    const result = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', base, pluginCommit], { env, allowOne: true })
    const [tree, ...names] = result.stdout.split('\0')
    const conflicts = names.filter(Boolean)
    const unknown = conflicts.filter(path => path !== 'package.json' && !preserved.includes(path))
    if (unknown.length || (result.status && !conflicts.length)) {
      throw new Error('Manual merge required for conflicts: ' + (unknown.join(', ') || result.stderr.trim()))
    }
    run(['read-tree', tree])
    const original = git(['ls-tree', '-z', base, '--', 'package.json', ...preserved], { env }).stdout.split('\0').filter(Boolean)
    if (original.length !== preserved.length + 1 || original.some(row => !/^100(?:644|755) blob /.test(row))) {
      throw new Error('Missing or unexpected Full-owned file')
    }
    const json = JSON.stringify({ ...pkg, version }, null, 2) + '\n'
    const blob = run(['hash-object', '-w', '--stdin'], json)
    const rows = original.map(row => row.endsWith('\tpackage.json') ? '100644 blob ' + blob + '\tpackage.json' : row)
    run(['update-index', '-z', '--index-info'], rows.join('\0') + '\0')
    const finalTree = run(['write-tree'])
    if (!writeObjects) return null
    return run(['commit-tree', finalTree, '-p', base, '-p', pluginCommit, '-m', 'Merge ' + pluginTag + ' into dsh-full for ' + tag])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function sync() {
  const { values: { tag: pluginTag, apply, 'object-only': objectOnly } } = parseArgs({
    options: {
      tag: { type: 'string' },
      apply: { type: 'boolean', default: false },
      'object-only': { type: 'boolean', default: false },
    },
  })
  if ((apply && objectOnly) || !pluginTag?.startsWith('dsh-v') || !versionPattern.test(pluginTag.slice(5))) {
    throw new Error('Usage: node tools/sync-plugin.mjs --tag dsh-vx.y.z [--apply | --object-only]')
  }
  if (read('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Fetch full history and tags before synchronizing')
  const base = commit('HEAD')
  const full = commit(fullRef)
  const writeObjects = apply || objectOnly
  if (writeObjects) assertCheckout(base, full)
  const pluginCommit = commit('refs/tags/' + pluginTag)
  const tip = commit(pluginRef)
  if (!ancestor(pluginCommit, tip)) throw new Error('Plugin tag must be in the history of origin/dsh-plugin')
  const pkg = manifest(base)
  const plugin = manifest(pluginCommit)
  const previousVersion = pkg.version
  const pluginVersion = plugin.version
  const [major, minor, patch] = parts(previousVersion)
  if (plugin.name !== pkg.name || pluginVersion !== pluginTag.slice(5)) {
    throw new Error('Plugin name or version does not match package.json and ' + pluginTag)
  }
  const info = { base, previousVersion, pluginTag, pluginVersion, pluginCommit, objectOnly }
  if (ancestor(pluginCommit, base)) {
    return { ...info, changed: false, applied: false, version: previousVersion, tag: 'dsh-full-v' + previousVersion, commit: base, preserved: [] }
  }

  // Check against the plugin tip, not just the requested tag, to reject a
  // tag on a side branch that predates the last integrated plugin release.
  const fork = git(['merge-base', '--all', base, tip], { allowOne: true }).stdout.trim()
  if (!fork || fork.includes('\n') || fork === base || !ancestor(fork, pluginCommit)) {
    throw new Error('Unrelated, divergent or reversed plugin history')
  }
  const preserved = policy(fork, pluginCommit, plugin)
  const incremented = [major, minor, patch + 1].join('.')
  const version = compare(pluginVersion, incremented) > 0 ? pluginVersion : incremented
  const tag = 'dsh-full-v' + version
  if (git(['show-ref', '--verify', '--quiet', 'refs/tags/' + tag], { allowOne: true }).status === 0) {
    throw new Error('Full release tag already exists: ' + tag)
  }
  const plan = { ...info, changed: true, applied: apply, version, tag, preserved }
  // --object-only lets a trusted publisher reproduce the tested commit using
  // fixed GIT_AUTHOR_* and GIT_COMMITTER_* values without checking out its tree.
  const next = candidate(plan, pkg, writeObjects)
  if (writeObjects) {
    assertCheckout(base, commit(fullRef))
    if (commit('refs/tags/' + pluginTag) !== pluginCommit || commit(pluginRef) !== tip) {
      throw new Error('Plugin refs changed during synchronization')
    }
  }
  if (apply) {
    // Fast-forward to the already prepared two-parent commit. Git protects
    // tracked, untracked and ignored work, with no merge state to abort.
    git(['merge', '--ff-only', '--no-overwrite-ignore', '--no-edit', next])
  }
  return { ...plan, commit: next }
}

try {
  console.log(JSON.stringify(sync()))
} catch (error) {
  console.error(JSON.stringify({ error: error.message }))
  process.exitCode = 1
}
