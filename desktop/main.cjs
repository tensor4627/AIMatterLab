'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, dialog, Menu, session, shell } = require('electron')
const { externalLink, localRequest, shellFile, startHost } = require('./host.cjs')

const { connectUpdates } = require('./desktop-updates.cjs')
const product = 'AIMatterLab'
const root = path.dirname(__dirname)
const runtime = app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(root, '.build', 'runtime')
const icon = path.join(root, 'assets', 'aimatterlab.ico')
const statusPage = path.join(__dirname, 'status.html')
const statusUrl = pathToFileURL(statusPage).href
const hidden = process.env.AIMATTERLAB_SMOKE === '1'
const userData = process.env.AIMATTERLAB_USER_DATA
  ? path.resolve(process.env.AIMATTERLAB_USER_DATA)
  : path.join(app.getPath('appData'), 'AIMatterLab Full')

let win
let host
let origin
let quitting = false
let busy = false
let checkUpdates

function focus() {
  if (!win || win.isDestroyed() || hidden) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

async function about() {
  const { response } = await dialog.showMessageBox(win, {
    type: 'info', title: '关于 ' + product, icon,
    message: product + '  ' + require('../package.json').version,
    detail: '在同一个工作空间中编排计算流程、管理计算资源并查看作业结果。',
    buttons: ['关闭', '开源许可'], defaultId: 0, cancelId: 0,
  })
  if (response === 1) {
    const error = await shell.openPath(path.join(runtime, 'THIRD_PARTY_NOTICES.txt'))
    if (error) dialog.showErrorBox(product, '无法打开开源许可文件。请检查安装目录中的 runtime 文件夹。')
  }
}

function reload() {
  if (busy || quitting) return
  if (!origin) void launch()
  else void win.loadURL(origin + '/').catch(() => status('renderer'))
}

function installMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '文件(&F)', submenu: [
      { label: '打开工作目录', click: () => { void shell.openPath(path.join(userData, 'workspace')) } },
      { type: 'separator' }, { label: '退出', role: 'quit', accelerator: 'Alt+F4' },
    ] },
    { label: '编辑(&E)', submenu: [
      { label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, { type: 'separator' },
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' },
      { label: '全选', role: 'selectAll' },
    ] },
    { label: '视图(&V)', submenu: [
      { label: '重新加载', accelerator: 'Ctrl+R', click: reload },
      { type: 'separator' }, { label: '放大', role: 'zoomIn' }, { label: '缩小', role: 'zoomOut' },
      { label: '实际大小', role: 'resetZoom' }, { label: '全屏', role: 'togglefullscreen' },
    ] },
    { label: '帮助(&H)', submenu: [
      { label: '检查更新…', click: () => checkUpdates?.() },
      { label: '关于 ' + product, click: () => { void about() } },
    ] },
  ]))
}

function protect(contents) {
  const ses = contents.session
  const allowed = (permission, url) => localRequest(url, origin) &&
    ['notifications', 'clipboard-sanitized-write'].includes(permission)
  ses.setPermissionCheckHandler((_wc, permission, url) => allowed(permission, url))
  ses.setPermissionRequestHandler((_wc, permission, respond, details) => respond(allowed(permission, details.requestingUrl)))
  ses.webRequest.onBeforeRequest(({ url }, respond) => {
    const local = shellFile(url, statusPage) || shellFile(url, icon) ||
      url.startsWith('data:') || url === 'about:blank' || localRequest(url, origin)
    respond({ cancel: !local })
  })
  contents.on('will-attach-webview', event => event.preventDefault())
  contents.on('will-redirect', (event, url) => {
    if (!localRequest(url, origin)) event.preventDefault()
  })
  function openLink(url) {
    const link = externalLink(url)
    if (link && localRequest(contents.getURL(), origin)) void shell.openExternal(link).catch(() => {})
  }
  contents.setWindowOpenHandler(({ url }) => {
    openLink(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event, url) => {
    if (localRequest(url, origin) && new URL(url).protocol === 'http:') return
    event.preventDefault()
    openLink(url)
  })
  // A retry is a same-document anchor in our own local status page.
  // Let it commit before starting the service. Starting another navigation
  // inside a cancelled will-navigate can abort the loading page on Windows.
  contents.on('did-navigate-in-page', (_event, url, mainFrame) => {
    if (mainFrame && !busy && shellFile(url, statusPage) && new URL(url).hash === '#loading' && contents.getURL() === url) reload()
  })
}

async function status(hash) {
  if (quitting || win.isDestroyed()) return
  const current = win.webContents.getURL()
  if (!shellFile(current, statusPage) || new URL(current).hash !== '#' + hash) await win.loadURL(statusUrl + '#' + hash)
  if (!hidden && !win.isDestroyed()) win.show()
}

async function stopHost() {
  const previous = host
  host = undefined
  origin = undefined
  if (previous) await previous.stop()
}

async function launch() {
  if (busy || quitting) return
  busy = true
  let failure = 'startup'
  try {
    await stopHost()
    await status('loading')
    if (quitting || win.isDestroyed()) return
    const current = startHost(runtime, userData)
    host = current
    const url = await current.ready
    if (host !== current) return
    origin = url.origin
    const ses = win.webContents.session
    // Exchange the private launch URL in the ephemeral partition. Only the
    // clean URL is ever handed to the renderer, its history and its errors.
    const options = { credentials: 'include', signal: AbortSignal.timeout(30000) }
    const login = await ses.fetch(url.href, options)
    // Electron may leave Response.url empty after a same-origin redirect.
    // The session's request filter confines every hop to this host.
    if (!login.ok) throw new Error('login')
    await login.body?.cancel()
    failure = 'science'
    const probe = await ses.fetch(origin + '/aimlab/bootstrap', options)
    if (!probe.ok || !(await probe.json()).settings) throw new Error('bootstrap')
    if (host !== current) return
    failure = 'startup'
    await win.loadURL(origin + '/')
    current.ended.then(() => {
      if (host !== current || quitting) return
      host = undefined
      origin = undefined
      void status('lost')
    })
  } catch {
    await stopHost()
    await status(failure)
  } finally {
    busy = false
  }
}

function createWindow() {
  installMenu()
  win = new BrowserWindow({
    width: 1440, height: 950, minWidth: 850, minHeight: 600,
    title: product, icon, show: false, autoHideMenuBar: true, backgroundColor: '#fcfbff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      session: session.fromPartition('aimatterlab', { cache: false }),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false,
    },
  })
  protect(win.webContents)
  checkUpdates = connectUpdates({
    win, runtime, hidden, currentVersion: require('../package.json').version,
    origin: () => origin,
    async prepare() {
      if (quitting || busy || !host) throw Error('Workspace unavailable')
      busy = true
      await stopHost()
    },
    recover() {
      if (quitting || win.isDestroyed()) return
      busy = false
      if (!host) void launch()
    },
  })
  win.on('page-title-updated', event => event.preventDefault())
  win.webContents.on('render-process-gone', () => {
    if (!quitting && host && !busy) void status('renderer')
  })
  void launch()
}

app.setName(product)
if (process.platform === 'win32') app.setAppUserModelId('org.aimatterlab.full')
try {
  fs.mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
} catch {
  if (!hidden) dialog.showErrorBox(product, '无法创建应用数据目录。请确认当前用户具有写入权限。')
  app.exit(1)
}
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', focus)
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', event => {
    if (quitting || !host) return
    event.preventDefault()
    quitting = true
    void stopHost().finally(() => app.quit())
  })
  app.whenReady().then(createWindow)
}
