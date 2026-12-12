'use strict'

const { contextBridge, ipcRenderer } = require('electron')
if (process.isMainFrame && location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  const invoke = (action, version) => ipcRenderer.invoke('aimatterlab:update', action, version)
  contextBridge.exposeInMainWorld('aimatterlabUpdates', {
    getState: () => invoke('getState'),
    check: () => invoke('check'),
    download: version => invoke('download', version),
    install: version => invoke('install', version),
    cancel: () => invoke('cancel'),
    subscribe(callback) {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on('aimatterlab:update-state', listener)
      return () => ipcRenderer.removeListener('aimatterlab:update-state', listener)
    },
  })
}
