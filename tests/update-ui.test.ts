import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  downloadProgress, updatePresentation, watchUpdates,
  type UpdateBridge, type UpdateState,
} from '../src/client/update-state.ts'

const idle: UpdateState = { currentVersion: '0.1.17', phase: 'idle' }
const available: UpdateState = { ...idle, phase: 'available', version: '0.1.18' }
const downloading: UpdateState = { ...available, phase: 'downloading' }
const downloaded: UpdateState = { ...available, phase: 'downloaded' }

function deferredState() {
  let resolve!: (state: UpdateState) => void
  const promise = new Promise<UpdateState>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(overrides: Partial<UpdateBridge> = {}) {
  let push = (_state: UpdateState) => {}
  let stopped = false
  const calls: string[] = []
  const bridge: UpdateBridge = {
    subscribe(listener) {
      push = listener
      return () => { stopped = true }
    },
    getState: async () => idle,
    check: async () => { calls.push('check'); return available },
    download: async version => { calls.push('download ' + version); return downloaded },
    install: async version => { calls.push('install ' + version); return { ...downloaded, phase: 'installing' } },
    cancel: async () => { calls.push('cancel'); return available },
    ...overrides,
  }
  const updates = watchUpdates(bridge)
  return { ...updates, push, calls, stopped: () => stopped, view: () => updatePresentation(updates.snapshot()) }
}

test('check, download and install require separate actions for the displayed version', async () => {
  const ui = fixture()
  await setImmediate()
  assert.equal(ui.view().current, '0.1.17')
  assert.equal(ui.view().action, 'check')
  const check = ui.run('check')
  assert.equal(ui.view().action, undefined)
  await ui.run('check')
  await check
  assert.match(ui.view().summary, /0\.1\.18/)
  assert.equal(ui.view().label, '下载更新')
  await ui.run('download', '0.1.19')
  await ui.run('install', '0.1.18')
  assert.deepEqual(ui.calls, ['check'])
  await ui.run('download', '0.1.18')
  assert.deepEqual(ui.calls, ['check', 'download 0.1.18'])
  assert.equal(ui.view().label, '安装更新')
  assert.match(ui.view().detail, /保存工作/)
  const install = ui.run('install', '0.1.18')
  assert.match(ui.view().summary, /等待安装确认/)
  await ui.run('install', '0.1.18')
  await install
  assert.deepEqual(ui.calls, ['check', 'download 0.1.18', 'install 0.1.18'])
  assert.equal(ui.view().action, undefined)
  ui.dispose()
})

test('progress is cancellable while download is pending and its late result cannot enable install', async () => {
  const task = deferredState()
  const ui = fixture({ download: () => task.promise })
  ui.push(available)
  const original = ui.run('download', '0.1.18')
  ui.push({ ...downloading, percent: 32.2, transferred: 1024 })
  assert.equal(ui.view().action, 'cancel')
  assert.deepEqual(ui.view().progress, { value: 32, size: '1.0 KB' })
  const cancel = ui.run('cancel', '0.1.18')
  ui.push({ ...downloading, percent: 34 })
  assert.equal(ui.view().action, undefined)
  assert.match(ui.view().summary, /正在取消/)
  await cancel
  task.resolve(downloaded)
  await original
  assert.equal(ui.view().action, 'download')
  assert.deepEqual(ui.calls, ['cancel'])
  ui.dispose()
})

test('manual updates open the official release through the version-only action', async () => {
  const ui = fixture()
  const external = { ...available, manualOnly: true, releaseUrl: 'https://example.invalid', message: 'file:///etc' }
  ui.push(external)
  assert.equal(ui.view().label, '打开发布页')
  assert.doesNotMatch(JSON.stringify(ui.view()), /example\.invalid|file:/)
  await ui.run('install', '0.1.18')
  await ui.run('download', external.releaseUrl)
  await ui.run('download', '0.1.18')
  assert.deepEqual(ui.calls, ['download 0.1.18'])
  ui.push({ ...downloaded, manualOnly: true })
  assert.equal(ui.view().action, 'download')
  ui.push({ ...available, version: '../setup.exe' })
  assert.equal(ui.view().action, 'check')
  await ui.run('download', '../setup.exe')
  assert.equal(ui.calls.length, 1)
  ui.dispose()
})

test('a push beats a late initial read and disposed subscriptions do not publish further changes', async () => {
  const read = deferredState()
  const ui = fixture({ getState: () => read.promise })
  const seen: string[] = []
  const off = ui.listen(view => seen.push(view.phase))
  ui.push(available)
  read.resolve(idle)
  await setImmediate()
  assert.equal(ui.view().action, 'download')
  off()
  ui.push(downloading)
  assert.deepEqual(seen, ['idle', 'available'])
  ui.dispose()
  assert.ok(ui.stopped())
  ui.push(downloaded)
  assert.equal(ui.snapshot().phase, 'downloading')
  await ui.run('cancel', '0.1.18')
  assert.equal(ui.calls.length, 0)
})

test('retries recover from rejected IPC without surfacing internal errors or unsafe URLs', async () => {
  const ui = fixture({ getState: async () => { throw Error('C:\\private\\updater') } })
  await setImmediate()
  assert.equal(ui.view().label, '重试更新')
  assert.doesNotMatch(ui.view().detail, /private/)
  await ui.run('check')
  assert.equal(ui.view().action, 'download')
  ui.push({ ...idle, phase: 'unavailable', checkedAt: '2026-12-12T10:20:00.000Z' })
  assert.match(ui.view().summary, /已是最新版本/)
  assert.match(ui.view().detail, /上次检查/)
  ui.push({ ...idle, phase: 'unsupported', message: '仅支持 Windows x64' })
  assert.equal(ui.view().detail, '仅支持 Windows x64')
  assert.equal(ui.view().action, undefined)
  ui.dispose()
})

test('unknown and invalid transfer sizes preserve an indeterminate progress bar', () => {
  assert.deepEqual(downloadProgress(downloading), { value: undefined, size: '' })
  assert.deepEqual(downloadProgress({ ...downloading, transferred: 1024 ** 2, total: 4 * 1024 ** 2 }),
    { value: 25, size: '1.0 MB / 4.0 MB' })
  assert.equal(downloadProgress({ ...downloading, percent: 0 }).value, 0)
  assert.equal(downloadProgress({ ...downloading, percent: 130 }).value, 100)
  assert.equal(downloadProgress({ ...downloading, percent: NaN, total: 0, transferred: -5 }).value, undefined)
})
