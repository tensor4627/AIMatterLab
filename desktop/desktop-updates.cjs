'use strict'

const path = require('node:path')
const { lstatSync } = require('node:fs')
const { app, dialog, ipcMain, powerMonitor, session, shell } = require('electron')
const { discover } = require('./update-feed.cjs')
const { createUpdates } = require('./updates.cjs')

// The download session has no access to renderer cookies or model credentials.
function updaterSession() {
  const net = session.fromPartition('electron-updater', { cache: false })
  net.webRequest.onBeforeRequest(({ url }, reply) => {
    const u = new URL(url)
    const github = (u.hostname === 'api.github.com' && u.pathname === '/repos/tensor4627/AIMatterLab/releases') ||
      (u.hostname === 'github.com' && u.pathname.startsWith('/tensor4627/AIMatterLab/releases/download/dsh-full-v')) ||
      ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(u.hostname)
    reply({ cancel: !github || u.protocol !== 'https:' || !!(u.username || u.password || u.port) })
  })
  net.webRequest.onBeforeSendHeaders(({ requestHeaders }, reply) => {
    for (const key of Object.keys(requestHeaders)) {
      if (/^(x-user-staging-id|authorization|cookie)$/i.test(key)) delete requestHeaders[key]
    }
    reply({ requestHeaders })
  })
  return net
}

// Use an idle deadline, not a total transfer deadline. Electron can keep
// the request alive even when a proxy never returns any response bytes.
function limitInactivity(executor) {
  const original = executor.addErrorAndTimeoutHandlers.bind(executor)
  executor.addErrorAndTimeoutHandlers = (request, reject) => {
    const ms = 60000
    original(request, reject, ms)
    const timer = setTimeout(() => {
      reject(Error('Update connection timed out'))
      request.abort()
    }, ms)
    const stop = () => clearTimeout(timer)
    request.once('abort', stop)
    request.once('error', stop)
    request.on('redirect', () => timer.refresh())
    request.once('response', response => {
      timer.refresh()
      response.on('data', () => timer.refresh())
      response.once('end', stop)
      response.once('error', stop)
      response.once('close', stop)
    })
  }
}

function connectUpdates({ win, runtime, currentVersion, hidden, origin, prepare, recover }) {
  const contents = win.webContents
  const trusted = () => !contents.isDestroyed() && !!origin() && contents.getURL().startsWith(origin() + '/')
  const net = updaterSession()
  const installed = app.isPackaged && process.platform === 'win32' && process.arch === 'x64' &&
    lstatSync(path.join(path.dirname(process.execPath), 'Uninstall AIMatterLab Full.exe'), { throwIfNoEntry: false })?.isFile()
  const manualOnly = !installed
  let updater
  let config
  if (installed) {
    const { NsisUpdater } = require(path.join(runtime, 'node_modules/electron-updater'))
    updater = new NsisUpdater()
    limitInactivity(updater.httpExecutor)
  }
  let preparing = false
  const service = createUpdates({
    currentVersion, manualOnly, updater, automatic: app.isPackaged && !hidden,
    async lookup() {
      if (updater) {
        config = await updater.configOnDisk.value
        if (config?.updaterCacheDirName !== 'aimatterlab-full-updater') throw Error('Invalid update config')
      }
      return discover((url, options) => net.fetch(url, options), currentVersion, Boolean(config?.publisherName))
    },
    notify(state) {
      if (trusted()) contents.send('aimatterlab:update-state', state)
      if (state.phase === 'error' && preparing) {
        preparing = false
        recover()
      }
    },
    openRelease: url => shell.openExternal(url),
    async confirm(candidate) {
      if (!trusted()) return false
      const warning = candidate.name.includes('-unsigned-') ? '此安装包未进行 Windows 代码签名。' : ''
      const result = await dialog.showMessageBox(win, {
        type: 'question', title: '更新 AIMatterLab Full',
        message: '现在安装 ' + candidate.version + ' 并重新启动？',
        detail: warning + '请先保存文件并检查作业。应用会关闭本地服务并断开当前终端，重新启动后请核对远程作业状态。',
        buttons: ['稍后', '安装并重启'], defaultId: 0, cancelId: 0,
      })
      return result.response === 1 && trusted()
    },
    async prepare() {
      preparing = true
      await prepare()
    },
  })
  ipcMain.handle('aimatterlab:update', (event, action, version) => {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame || !trusted()) throw Error('Unknown caller')
    switch (action) {
      case 'getState': return service.getState()
      case 'check': return service.check()
      case 'cancel': return service.cancel()
      case 'download':
      case 'install':
        if (typeof version === 'string' && version.length <= 32) return service[action](version)
    }
    throw Error('Invalid update action')
  })
  const due = () => { void service.check(false) }
  win.on('focus', due)
  powerMonitor.on('resume', due)
  app.once('before-quit', () => {
    service.dispose()
    powerMonitor.off('resume', due)
    ipcMain.removeHandler('aimatterlab:update')
  })
  due()
  return () => {
    if (!trusted()) return
    void contents.executeJavaScript('window.dispatchEvent(new CustomEvent("aimatterlab:settings",{detail:"general"}))').catch(() => {})
    void service.check()
  }
}
module.exports = { connectUpdates, limitInactivity }
