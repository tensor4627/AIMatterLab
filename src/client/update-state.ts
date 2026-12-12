export interface UpdateState {
  readonly phase: 'idle' | 'checking' | 'unavailable' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error' | 'unsupported'
  readonly currentVersion: string
  readonly version?: string
  readonly percent?: number
  readonly transferred?: number
  readonly total?: number
  readonly message?: string
  readonly checkedAt?: string
  readonly manualOnly?: boolean
}

export interface UpdateBridge {
  getState(): Promise<UpdateState>
  check(): Promise<UpdateState>
  download(version: string): Promise<UpdateState>
  install(version: string): Promise<UpdateState>
  cancel(): Promise<UpdateState>
  subscribe(listener: (state: UpdateState) => void): () => void
}

type Action = 'check' | 'download' | 'install' | 'cancel'
export type UpdateView = UpdateState & { readonly pending?: Action | 'getState' }

function version(value?: string) {
  return value && /^v?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i.test(value) ? value : undefined
}

function bytes(value: number) {
  if (value < 1024) return Math.floor(value) + ' B'
  const unit = value < 1024 ** 2 ? 1 : value < 1024 ** 3 ? 2 : 3
  return (value / 1024 ** unit).toFixed(1) + [' B', ' KB', ' MB', ' GB'][unit]
}

export function downloadProgress({ percent, transferred, total }: UpdateState) {
  const knownTotal = total !== undefined && Number.isFinite(total) && total > 0 ? total : undefined
  const received = transferred !== undefined && Number.isFinite(transferred) && transferred >= 0 ? transferred : undefined
  const estimate = percent !== undefined && Number.isFinite(percent) ? percent :
    knownTotal && received !== undefined ? received / knownTotal * 100 : undefined
  const value = estimate === undefined ? undefined : Math.max(0, Math.min(100, Math.floor(estimate)))
  const size = received === undefined ? '' : bytes(received) + (knownTotal ? ' / ' + bytes(knownTotal) : '')
  return { value, size }
}

export function updatePresentation(view: UpdateView) {
  const { phase, pending, manualOnly } = view
  const target = version(view.version)
  const current = version(view.currentVersion)
  const targetLabel = target ? ' ' + target : ''
  const date = view.checkedAt && new Date(view.checkedAt)
  const checked = date && Number.isFinite(date.getTime())
    ? '上次检查 ' + date.toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) : ''
  // The desktop owns destinations. Never turn release metadata or diagnostics
  // into navigable links, filenames or IPC arguments.
  const text = view.message?.trim()
  const message = text && !/https?:|file:|[/\\]|[\u0000-\u001f]/i.test(text) ? text.slice(0, 200) : ''
  const progress = phase === 'downloading' ? downloadProgress(view) : undefined
  let action: Action | undefined
  let label = ''
  let summary = ''
  let detail = ''
  switch (phase) {
    case 'idle':
      action = 'check'
      label = '检查更新'
      detail = message || checked
      break
    case 'checking':
      summary = '正在检查更新…'
      break
    case 'unavailable':
      action = 'check'
      label = '检查更新'
      summary = '已是最新版本'
      detail = checked
      break
    case 'available':
    case 'downloaded':
      if (!target) {
        summary = '未获取到目标版本，请重新检查。'
        action = 'check'
        label = '重新检查'
      } else if (manualOnly) {
        summary = '有新版本' + targetLabel
        detail = message || '请从官方发布页下载新版本并手动更新。'
        action = 'download'
        label = '打开发布页'
      } else if (phase === 'downloaded') {
        summary = '已下载' + targetLabel
        detail = '安装前请保存工作并检查运行中的任务。安装时会再次确认。'
        action = 'install'
        label = '安装更新'
      } else {
        summary = '有新版本' + targetLabel
        detail = message || '下载完成后可自行选择安装时间。'
        action = 'download'
        label = '下载更新'
      }
      break
    case 'downloading':
      summary = '正在下载' + targetLabel
      action = 'cancel'
      label = '取消下载'
      break
    case 'installing':
      summary = '正在安装' + targetLabel
      break
    case 'error':
      summary = '更新失败'
      detail = message || '请检查网络连接后重试。'
      action = 'check'
      label = '重试更新'
      break
    case 'unsupported':
      summary = '此版本不支持应用内更新'
      detail = message
      break
  }
  if (pending && !(pending === 'download' && phase === 'downloading')) {
    action = undefined
    summary = {
      getState: '正在读取版本…', check: '正在检查更新…', download: manualOnly ? '正在打开发布页…' : '正在准备下载…',
      install: phase === 'installing' ? summary : '等待安装确认…', cancel: '正在取消下载…',
    }[pending]
    detail = ''
  }
  return { current, target, summary, detail, label, action, progress }
}

// Both the sidebar and the settings section reflect the same desktop process.
// A push can supersede a delayed initial read or an older download response.
export function watchUpdates(bridge: UpdateBridge) {
  let view: UpdateView = { phase: 'idle', currentVersion: '', pending: 'getState' }
  let revision = 0
  let disposed = false
  const listeners = new Set<(view: UpdateView) => void>()
  function publish(next: UpdateView) {
    view = next
    for (const listener of listeners) listener(view)
  }
  function receive(next: UpdateState) {
    if (disposed) return
    const { pending } = view
    if (next.phase === 'downloading' && (pending === 'download' || pending === 'cancel')) {
      publish({ ...next, pending })
      return
    }
    if ((next.phase === 'checking' && pending === 'check') || (next.phase === 'installing' && pending === 'install')) {
      publish({ ...next, pending })
      return
    }
    revision++
    publish(next)
  }
  async function request(pending: Action | 'getState', target?: string) {
    const ticket = ++revision
    publish({ ...view, pending })
    try {
      const state = pending === 'download' || pending === 'install'
        ? await bridge[pending](target!) : await bridge[pending]()
      if (!disposed && ticket === revision) receive(state)
    } catch {
      if (!disposed && ticket === revision) receive({
        phase: 'error', currentVersion: view.currentVersion, manualOnly: view.manualOnly,
        message: '无法与更新服务通信，请稍后重试。',
      })
    }
  }
  let unsubscribe: (() => void) | undefined
  try {
    unsubscribe = bridge.subscribe(receive)
  } catch {
    // A failed preload subscription must not prevent other client slots loading.
    receive({ phase: 'error', currentVersion: '', message: '无法连接更新服务，请重新启动应用。' })
  }
  if (view.pending === 'getState') void request('getState')
  return {
    snapshot: () => view,
    listen(listener: (next: UpdateView) => void) {
      listeners.add(listener)
      listener(view)
      return () => { listeners.delete(listener) }
    },
    run(action: Action, target?: string) {
      const allowed = updatePresentation(view)
      if (disposed || action !== allowed.action || allowed.target !== target) return
      return request(action, target)
    },
    dispose() {
      disposed = true
      listeners.clear()
      unsubscribe?.()
    },
  }
}
