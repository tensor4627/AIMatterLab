'use strict'

const { configureUpdater, selectFeed, validateInfo, verifyInstaller } = require('./update-feed.cjs')

// Same ordinary-update cadence as DSH desktop. A check never starts a download.
const interval = 600_000
const maximum = 3_600_000
function nextDelay(failures, random = Math.random) {
  const base = Math.min(maximum, interval * 2 ** failures)
  const lower = base * 0.8
  return Math.round(lower + (Math.min(maximum, base * 1.2) - lower) * random())
}

function createUpdates({ currentVersion, updater, lookup, manualOnly, notify, confirm, openRelease,
  automatic = true, now = Date.now, verify = verifyInstaller, prepare = async () => {} }) {
  let state = { currentVersion, phase: 'idle', manualOnly }
  let candidate, token, file, checking, timer
  let stopped = false
  let next = 0
  let failures = 0
  let checkedAt
  const set = (phase, fields = {}) => {
    if (stopped) return state
    state = { phase, currentVersion, manualOnly, checkedAt, ...fields }
    notify(state)
    return state
  }
  function schedule(failed) {
    if (!automatic || stopped) return
    clearTimeout(timer)
    failures = failed ? Math.min(3, failures + 1) : 0
    const delay = nextDelay(failures)
    next = now() + delay
    timer = setTimeout(() => { void check(false) }, delay)
    timer.unref()
  }
  function fail(message) {
    candidate = token = file = undefined
    schedule(true)
    return set('error', { message })
  }
  function available() {
    return set('available', { version: candidate.version, total: candidate.size })
  }
  async function probe() {
    try {
      const release = await lookup()
      if (stopped) return state
      if (release && !manualOnly) {
        selectFeed(updater, release.version)
        const result = await updater.checkForUpdates()
        if (stopped) return state
        release.sha512 = validateInfo(result, release)
        token = result.cancellationToken
      }
      candidate = release
      checkedAt = new Date(now()).toISOString()
      schedule(false)
      return candidate ? available() : set('unavailable')
    } catch {
      return fail('无法检查更新。请检查网络连接，或稍后重试。')
    } finally {
      checking = undefined
    }
  }
  function check(manual = true) {
    if (checking) return checking
    if (stopped || (!manual && (!automatic || now() < next)) ||
        ['downloading', 'downloaded', 'installing'].includes(state.phase)) return Promise.resolve(state)
    clearTimeout(timer)
    candidate = token = file = undefined
    set('checking')
    checking = Promise.resolve().then(probe)
    return checking
  }
  const onProgress = ({ percent, transferred, total }) => {
    if (state.phase !== 'downloading' || token?.cancelled) return
    set('downloading', { version: candidate.version, percent, transferred, total })
  }
  const onError = () => {
    // checkForUpdates and downloadUpdate deliver their failures via promises.
    if (state.phase === 'installing') fail('启动安装程序失败。请重新检查更新。')
  }
  if (updater) {
    configureUpdater(updater)
    updater.on('download-progress', onProgress)
    updater.on('error', onError)
  }
  async function download(version) {
    if (stopped || state.phase !== 'available' || !candidate || version !== candidate.version) return state
    if (manualOnly) {
      try { await openRelease(candidate.releaseUrl) }
      catch { return fail('未能打开发布页。请检查默认浏览器。') }
      return state
    }
    clearTimeout(timer)
    const active = token
    set('downloading', { version, percent: 0, total: candidate.size, transferred: 0 })
    try {
      const files = await updater.downloadUpdate(active)
      if (!stopped && !active.cancelled) await verify(updater, candidate, files[0])
      if (!stopped && !active.cancelled) {
        file = files[0]
        return set('downloaded', { version })
      }
    } catch {
      if (!active.cancelled) return fail('更新下载或校验失败。请重新检查更新。')
    }
    if (stopped) return state
    candidate = token = undefined
    schedule(false)
    return set('idle', { message: '已取消下载。' })
  }
  async function install(version) {
    if (stopped || state.phase !== 'downloaded' || !candidate || !file ||
        version !== candidate.version || manualOnly) return state
    set('installing', { version })
    try {
      if (!await confirm(candidate)) return set('downloaded', { version })
      if (stopped) return state
      // A previously checked file can be replaced while waiting for approval.
      await verify(updater, candidate, file)
      if (stopped) return state
      await prepare()
      if (!stopped) updater.quitAndInstall(true, true)
      return state
    } catch {
      return fail('安装前校验或准备失败。请重新检查更新。')
    }
  }
  return {
    getState: () => state, check, download, install,
    cancel() {
      if (state.phase === 'downloading' && !stopped) token?.cancel()
      return state
    },
    dispose() {
      stopped = true
      clearTimeout(timer)
      if (state.phase === 'downloading') token?.cancel()
      updater?.off('download-progress', onProgress)
      // The updater can still emit an error for an interrupted transfer on quit.
    },
  }
}
module.exports = { createUpdates, nextDelay }
