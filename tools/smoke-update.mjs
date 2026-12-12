/**
 * node tools/smoke-update.mjs --old <previous setup.exe> --new <candidate setup.exe>
 * Windows download qualification only. No installer, application or external server is launched.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import electron from 'electron'

const root = resolve(import.meta.dirname, '..')
const runtime = createRequire(join(root, 'runtime', 'package.json'))
const cacheName = 'aimatterlab-full-updater'

async function launch() {
  const { values } = parseArgs({ options: { old: { type: 'string' }, new: { type: 'string' } } })
  assert.ok(values.old && values.new, 'Pass --old <previous setup.exe> --new <candidate setup.exe>')
  const home = await mkdtemp(join(tmpdir(), 'aimatterlab-delta-'))
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|SystemDrive|ComSpec|WINDIR|ProgramFiles(?:\(x86\))?|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)))
    await mkdir(join(home, 'local'))
    await mkdir(join(home, 'roaming'))
    const fixture = spawn(electron, ['--disable-background-networking', '--no-proxy-server', fileURLToPath(import.meta.url)], {
      cwd: home, windowsHide: true, timeout: 300000, stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
        TMP: home, TEMP: home, AML_TEST_FROM: resolve(values.old), AML_TEST_TO: resolve(values.new),
      },
    })
    const [code, signal] = await once(fixture, 'exit')
    assert.equal(signal, null)
    assert.equal(code, 0, 'Local download qualification failed')
  } finally {
    assert.equal(dirname(home), resolve(tmpdir()))
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function digests(path) {
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  for await (const chunk of createReadStream(path)) {
    sha256.update(chunk)
    sha512.update(chunk)
  }
  return { sha256: sha256.digest('hex'), sha512: sha512.digest('base64') }
}

async function artifact(file) {
  const name = basename(file)
  const match = /^AIMatterLab-Full-(\d+\.\d+\.\d+)-win-x64(?:-unsigned)?-setup\.exe$/.exec(name)
  assert.ok(match, 'Expected an AIMatterLab Full Windows x64 installer filename')
  const version = match[1]
  const base = '/tensor4627/AIMatterLab/releases/download/dsh-full-v' + version + '/'
  const map = await readFile(file + '.blockmap')
  assert.ok(map.length > 0)
  return { name, file, version, base, map, size: (await stat(file)).size }
}

async function listen(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

// Serve an exact allowlist of release files. The release route redirects to a
// different loopback origin like a GitHub asset redirected to its file store.
async function mirror(previous, next, feed, expected) {
  const requests = []
  const errors = []
  const releasePaths = new Map([
    [next.base + 'latest.yml', feed],
    [previous.base + previous.name + '.blockmap', previous.map],
    [next.base + next.name + '.blockmap', next.map],
    [next.base + next.name, next.file],
  ])
  const assets = await listen((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    const item = releasePaths.get(pathname)
    if (!item || request.method !== 'GET') return response.writeHead(404).end()
    if (Buffer.isBuffer(item)) {
      requests.push({ kind: basename(pathname), bytes: item.length })
      return response.writeHead(200, { 'Content-Length': item.length }).end(item)
    }
    const range = request.headers.range
    const match = range && /^bytes=(\d+)-(\d+)$/.exec(range)
    const start = match ? Number(match[1]) : 0
    const end = match ? Number(match[2]) : next.size - 1
    if ((range && !match) || start > end || end >= next.size) return response.writeHead(416).end()
    const headers = { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' }
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + next.size
    const stream = createReadStream(item, { start, end })
    requests.push({ kind: range ? 'range' : 'full', get bytes() { return stream.bytesRead } })
    response.writeHead(range ? 206 : 200, headers)
    pipeline(stream, response).catch(error => errors.push(error.message))
  })
  const origin = server => 'http://127.0.0.1:' + server.address().port
  const releases = await listen((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    if (request.url === '/repos/tensor4627/AIMatterLab/releases?per_page=100&page=1') {
      const assets = [
        { name: next.name, size: next.size, state: 'uploaded', digest: 'sha256:' + expected.sha256 },
        { name: 'latest.yml', size: feed.length, state: 'uploaded' },
        { name: next.name + '.blockmap', size: next.map.length, state: 'uploaded' },
      ]
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { draft: false, prerelease: false, tag_name: 'dsh-full-v' + next.version, assets },
      ]))
    }
    if (!releasePaths.has(pathname)) return response.writeHead(404).end()
    response.writeHead(302, { Location: origin(assets) + pathname + '?asset=local', 'Cache-Control': 'no-store' }).end()
  })
  return {
    releases, assets, requests, errors,
    async close() {
      await Promise.all([releases, assets].map(server => new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })))
    },
  }
}

async function qualify(home) {
  const require = createRequire(import.meta.url)
  const { discover } = require('../desktop/update-feed.cjs')
  const { createUpdates } = require('../desktop/updates.cjs')
  const { limitInactivity } = require('../desktop/desktop-updates.cjs')
  const { NsisUpdater } = runtime('electron-updater')
  const { ElectronHttpExecutor, getNetSession } = runtime('electron-updater/out/electronHttpExecutor.js')
  const previous = await artifact(process.env.AML_TEST_FROM)
  const next = await artifact(process.env.AML_TEST_TO)
  const expected = await digests(next.file)
  const feed = await readFile(join(dirname(next.file), 'latest.yml'))
  const mirrorServer = await mirror(previous, next, feed, expected)
  const { requests, releases, assets, errors } = mirrorServer

  // Native Electron networking and redirects. Substitute only the GitHub host
  // at the socket boundary; the provider still chooses the actual release URLs.
  class LocalExecutor extends ElectronHttpExecutor {
    createRequest(options, callback) {
      if (options.hostname === 'github.com' && options.protocol === 'https:') {
        return super.createRequest({ ...options, hostname: '127.0.0.1', protocol: 'http:', port: releases.address().port }, callback)
      }
      assert.equal(options.hostname, '127.0.0.1')
      assert.equal(Number(options.port), assets.address().port)
      return super.createRequest(options, callback)
    }
  }

  async function scenario(cached) {
    const directory = join(home, cached ? 'differential' : 'fallback')
    const cache = join(directory, cacheName)
    await mkdir(cache, { recursive: true })
    if (cached) await copyFile(previous.file, join(cache, 'installer.exe'))
    const appUpdateConfigPath = join(directory, 'app-update.yml')
    await writeFile(appUpdateConfigPath, JSON.stringify({ updaterCacheDirName: cacheName }))
    const forbidden = () => assert.fail('The updater must not install, quit or relaunch')
    const updater = new NsisUpdater(undefined, {
      version: previous.version, name: 'AIMatterLab Full', isPackaged: true,
      appUpdateConfigPath, userDataPath: directory, baseCachePath: directory,
      whenReady: async () => {}, quit: forbidden, relaunch: forbidden, onQuit: forbidden,
    })
    updater.install = updater.doInstall = updater.quitAndInstall = forbidden
    updater.httpExecutor = new LocalExecutor()
    limitInactivity(updater.httpExecutor)
    const states = new Set()
    const service = createUpdates({
      currentVersion: previous.version, updater, manualOnly: false, automatic: false,
      notify: state => states.add(state.phase),
      openRelease: forbidden, confirm: forbidden, prepare: forbidden,
      lookup: () => discover((url, options) => {
        const api = new URL(url)
        assert.equal(api.origin, 'https://api.github.com')
        return getNetSession().fetch('http://127.0.0.1:' + releases.address().port + api.pathname + api.search, options)
      }, previous.version, !previous.name.includes('-unsigned-')),
    })
    try {
      assert.equal(updater.autoDownload, false)
      assert.equal(updater.autoInstallOnAppQuit, false)
      assert.equal(updater.disableDifferentialDownload, false)
      assert.equal(updater.disableWebInstaller, true)
      const checked = await service.check()
      assert.equal(checked.phase, 'available', checked.message)
      assert.equal(checked.version, next.version)
      assert.deepEqual(requests.map(req => req.kind), ['latest.yml'])
      const result = await service.download(checked.version)
      assert.equal(result.phase, 'downloaded', result.message)
      assert.deepEqual([...states], ['checking', 'available', 'downloading', 'downloaded'])
      assert.equal(dirname(updater.installerPath), join(cache, 'pending'))
      assert.deepEqual(await digests(updater.installerPath), expected, 'Reconstructed installer differs from the candidate')
    } finally {
      service.dispose()
    }
    assert.deepEqual(errors, [])
    const ranges = requests.filter(r => r.kind === 'range')
    const full = requests.filter(r => r.kind === 'full')
    const transferred = ranges.reduce((sum, r) => sum + r.bytes, 0)
    const mapBytes = requests.filter(r => r.kind.endsWith('.blockmap')).reduce((sum, r) => sum + r.bytes, 0)
    if (cached) {
      assert.equal(full.length, 0, 'Differential update unexpectedly fell back to a full download')
      assert.ok(ranges.length > 0 && transferred > 0)
      assert.equal(mapBytes, previous.map.length + next.map.length)
      assert.ok(transferred + mapBytes < next.size, 'No net savings after both block maps')
    } else {
      assert.equal(full.length, 1)
      assert.equal(full[0].bytes, next.size)
    }
    requests.length = 0
    return { ranges: ranges.length, rangeBytes: transferred, fullBytes: full[0]?.bytes ?? 0, mapBytes, verified: true }
  }

  try {
    const network = getNetSession()
    await network.setProxy({ mode: 'direct' })
    const allowed = [assets, releases].map(server => 'http://127.0.0.1:' + server.address().port)
    network.webRequest.onBeforeRequest(({ url }, respond) => respond({ cancel: !allowed.includes(new URL(url).origin) }))
    const delta = await scenario(true)
    const fallback = await scenario(false)
    const saved = next.size - delta.rangeBytes - delta.mapBytes
    console.log(JSON.stringify({
      from: previous.version, to: next.version, feed: 'latest.yml',
      ...expected, bytes: next.size, delta, savedBytes: saved,
      savedPercent: Number((100 * saved / next.size).toFixed(2)), fallback, installerExecuted: false,
    }, null, 2))
  } finally {
    await mirrorServer.close()
  }
}

if (process.platform !== 'win32') throw new Error('Windows x64 is required for NSIS qualification')
if (process.versions.electron) {
  const { app } = electron
  const home = process.cwd()
  assert.ok(basename(home).startsWith('aimatterlab-delta-') && process.env.TEMP === home)
  app.setPath('userData', home)
  app.setPath('sessionData', home)
  // Electron emits ready only after the ESM entry has finished evaluating.
  app.whenReady().then(() => qualify(home)).then(() => app.exit(0), error => {
    console.error(error)
    app.exit(1)
  })
} else {
  await launch()
}
