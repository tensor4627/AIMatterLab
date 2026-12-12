'use strict'

const path = require('node:path')
const fs = require('node:fs')
const { fileURLToPath } = require('node:url')
const { spawn } = require('node:child_process')

// Windows' child.kill('SIGTERM') skips Node's signal handlers. Closing a private
// IPC pipe instead also disposes the profile if Electron exits unexpectedly.
const guard = 'process.once("disconnect",()=>{if(!process.emit("SIGTERM"))process.exit(0)})'
const parentMonitor = 'data:text/javascript,' + encodeURIComponent(guard)

function hostOptions(runtime, userData, inherited = process.env) {
  const modules = path.join(runtime, 'node_modules')
  const cli = path.join(modules, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const patch = path.join(modules, 'aimatterlab', 'cordis.patch.yml')
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) =>
    !/^(DSH_|AIMLAB_|AIMATTERLAB_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$|NODE_DEBUG$)/i.test(key)))
  return {
    executable: path.join(runtime, 'node.exe'),
    args: ['--import', parentMonitor, cli, 'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'],
    options: {
      cwd: path.join(userData, 'workspace'),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
      env: {
        ...env,
        DSH_HOME: path.join(userData, 'harness'),
        DSH_AGENTS_HOME: path.join(userData, 'agents'),
        AIMLAB_DATA_DIR: path.join(userData, 'science'),
        AIMLAB_DEFAULT_MODE: '1',
        DSH_TELEMETRY_DISABLED: '1',
      },
    },
  }
}

function launchUrl(line) {
  const match = /^dsh web: (http:\/\/127\.0\.0\.1:\d{1,5}\/\?token=[a-zA-Z0-9_-]+)\r?$/.exec(line)
  if (!match || !URL.canParse(match[1])) return null
  const url = new URL(match[1])
  return Number(url.port) > 0 ? url : null
}

function externalLink(raw) {
  if (!URL.canParse(raw) || /[\u0000-\u001f\\]/.test(raw)) return null
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.password || url.username) return null
  if (/^(?:127\.|0\.0\.0\.0$|localhost\.?$|\[::(?:1)?\]$)/i.test(url.hostname)) return null
  return url.href
}

// Electron and Node can spell the same Windows short name as ~1 or %7E1.
// Compare the decoded path only to a known packaged file, never a directory.
function shellFile(raw, file) {
  if (!raw.startsWith('file:')) return false
  try {
    const url = new URL(raw)
    return !url.host && !url.search && fileURLToPath(url) === file
  } catch {
    return false
  }
}

function localRequest(raw, origin) {
  if (!origin || !URL.canParse(raw)) return false
  const url = new URL(raw)
  if (url.username || url.password) return false
  return url.origin === origin || (url.protocol === 'ws:' && 'http://' + url.host === origin)
}

// Always drain stdout, but never print, save or forward the launch credential.
// The URL may straddle a pipe boundary and unrelated log lines may be very long.
function supervise(child, startupMs = 90000) {
  let stopping
  const ended = new Promise(resolve => {
    child.once('error', () => { if (!child.pid) resolve() })
    child.once('exit', () => resolve())
  })
  function stop() {
    if (!stopping) {
      if (child.connected) child.disconnect()
      const timeout = setTimeout(() => child.kill(), 7000)
      stopping = ended.finally(() => clearTimeout(timeout))
    }
    return stopping
  }

  const ready = new Promise((resolve, reject) => {
    let pending = ''
    const timeout = setTimeout(() => {
      reject(new Error('timeout'))
      void stop()
    }, startupMs)
    function read(chunk) {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()
      if (pending.length > 8192) pending = '…'
      for (const line of lines) {
        const url = launchUrl(line)
        if (url) {
          finish()
          resolve(url)
          return
        }
      }
    }
    function finish() {
      clearTimeout(timeout)
      child.stdout.off('data', read)
      child.stdout.resume()
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', read)
    ended.then(() => {
      finish()
      reject(new Error('startup'))
    })
  })
  return { ready, ended, stop }
}

function startHost(runtime, userData) {
  // The loader canonicalizes installed modules. Use the same spelling for
  // the CLI, its patch and the profile when reloading a writable setting.
  fs.mkdirSync(userData, { recursive: true })
  const { executable, args, options } = hostOptions(fs.realpathSync.native(runtime), fs.realpathSync.native(userData))
  fs.mkdirSync(options.cwd, { recursive: true })
  return supervise(spawn(executable, args, options))
}

module.exports = { externalLink, hostOptions, launchUrl, localRequest, shellFile, startHost, supervise }
