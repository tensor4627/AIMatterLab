import { sortJobsForPanel } from '../shared/job-sort.ts'
import type {
  AimlabEvent,
  ClusterProbeResult,
  JobRecord,
  JobStatus,
  PendingJobStop,
  PluginSettings,
  ResourceRecord,
  ResourceStatusSnapshot,
  TerminalSnapshot,
  ToolTemplate,
  TransferProgress,
  WorkflowRecord,
} from '../shared/types.ts'
import type { ClientContext } from './runtime.ts'

export type { TerminalSnapshot }

export interface ClientSkillSummary {
  readonly name: string
  readonly description: string
  readonly source?: 'bundled' | 'user'
  readonly kind?: 'cluster' | 'tool' | 'workflow'
}

export interface BootstrapPayload {
  readonly eventSequence?: number
  readonly settings: PluginSettings
  readonly skills: readonly ClientSkillSummary[]
  readonly customTools: readonly ToolTemplate[]
  readonly resources: readonly ResourceRecord[]
  readonly sshStatuses: readonly ResourceStatusSnapshot[]
  readonly workflows: readonly WorkflowRecord[]
  readonly jobs: readonly JobRecord[]
  readonly pendingStops?: readonly PendingJobStop[]
  readonly terminals: readonly TerminalSnapshot[]
}

export interface JobAlertItem {
  readonly id: string
  readonly jobId: string
  readonly status: JobStatus
  readonly title: string
}

export interface ClientStoreState {
  readonly loaded: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly settings: PluginSettings | null
  readonly skills: readonly ClientSkillSummary[]
  readonly customTools: readonly ToolTemplate[]
  readonly resources: readonly ResourceRecord[]
  readonly sshStatuses: Readonly<Record<string, ResourceStatusSnapshot>>
  readonly workflows: readonly WorkflowRecord[]
  readonly jobs: readonly JobRecord[]
  readonly pendingStops: readonly PendingJobStop[]
  readonly terminals: readonly TerminalSnapshot[]
  readonly alerts: readonly JobAlertItem[]
}

let store: ClientStoreState = {
  loaded: false,
  loading: false,
  error: null,
  settings: null,
  skills: [],
  customTools: [],
  resources: [],
  sshStatuses: {},
  workflows: [],
  jobs: [],
  pendingStops: [],
  terminals: [],
  alerts: [],
}

const listeners = new Set<() => void>()
const composerListeners = new Set<(event: ComposerEvent) => void>()
const terminalDataListeners = new Set<(terminal: TerminalSnapshot) => void>()
const terminalInputQueues = new Map<string, Promise<void>>()
const earlyTerminalOutput = new Map<string, TerminalOutput>()
let openingTerminals = 0
let eventSource: EventSource | null = null
let activeSessionId: string | undefined
let snapshotSequence = -1
let pendingBootstrap: {
  readonly controller: AbortController
  readonly changes: SequencedSnapshotChange[]
  readonly openedTerminals: Set<string>
  readonly closedTerminals: Set<string>
} | undefined

type TerminalOutput = Pick<TerminalSnapshot, 'buffer' | 'alive' | 'outputOffset'>
type SnapshotChange = Extract<AimlabEvent, {
  type: 'workflow.updated' | 'job.updated' | 'job.deleted' | 'job.stops.updated' | 'ssh.status' | 'settings.updated'
}>
type SequencedSnapshotChange = SnapshotChange & { readonly eventSequence?: number }

export type ComposerEvent = Extract<AimlabEvent, {
  type: 'ready' | 'mode.updated' | 'workflow.updated' | 'job.updated' | 'job.deleted'
}> & { readonly eventSequence?: number }

export interface ComposerActivity {
  readonly workflows: readonly WorkflowRecord[]
  readonly jobs: readonly JobRecord[]
  readonly eventSequence: number
}

const emptyTerminalOutput: TerminalOutput = { buffer: '', alive: true, outputOffset: 0 }

function emitStore(): void {
  for (const fn of listeners) fn()
}

export function dismissAlert(alertId: string): void {
  store = { ...store, alerts: store.alerts.filter((a) => a.id !== alertId) }
  emitStore()
}

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly fileId?: string

  constructor(message: string, status: number, extra?: { readonly code?: string; readonly fileId?: string }) {
    super(message)
    this.status = status
    this.code = extra?.code
    this.fileId = extra?.fileId
  }
}

async function apiFetch<T>(url: string, init?: RequestInit, onProgress?: (value: TransferProgress) => void): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  if (onProgress && res.ok && res.body && res.headers.get('content-type')?.startsWith('application/x-ndjson')) {
    return readTransfer<T>(res.body, onProgress)
  }
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: string; fileId?: string }
  if (!res.ok) {
    throw new ApiError(data.error || `HTTP ${res.status}`, res.status, { code: data.code, fileId: data.fileId })
  }
  if (onProgress && data?.ok !== true) throw new Error(data?.error || '未收到传输完成回执，请核对目标文件。')
  return data as T
}

// Network chunks can split both UTF-8 characters and individual progress frames.
async function readTransfer<T>(body: ReadableStream<Uint8Array>, onProgress: (value: TransferProgress) => void): Promise<T> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      const lines = (pending + decoder.decode(value, { stream: !done })).split('\n')
      pending = done ? '' : lines.pop()!
      for (const line of lines) {
        if (!line.trim()) continue
        const frame = JSON.parse(line)
        if (frame.error !== undefined) throw new Error(frame.error)
        if (frame.ok === true) return frame as T
        if (frame.progress) onProgress(frame.progress)
      }
      if (done) throw new Error('未收到传输完成回执，请核对目标文件。')
    }
  } finally {
    reader.releaseLock()
  }
}

function apiPost<T>(url: string, payload: object, signal?: AbortSignal): Promise<T> {
  return apiFetch<T>(url, { method: 'POST', body: JSON.stringify(payload), signal })
}

function sendTerminalInput(termId: string, data: string): Promise<void> {
  const previous = terminalInputQueues.get(termId) ?? Promise.resolve()
  const pending = previous.then(async () => {
    await apiPost('/aimlab/terminals/input', { termId, data })
  })
  terminalInputQueues.set(termId, pending)
  // The host may have received failed input. Discard already queued keys and Enter without retrying.
  const release = () => {
    if (terminalInputQueues.get(termId) === pending) terminalInputQueues.delete(termId)
  }
  void pending.then(release, release)
  return pending
}

const terminalOffset = (terminal: TerminalOutput): number => terminal.outputOffset ?? terminal.buffer.length

function appendTerminalData(terminal: TerminalOutput, data: string, offset = terminalOffset(terminal)): TerminalOutput {
  const previousOffset = terminalOffset(terminal)
  const nextOffset = offset + data.length
  if (nextOffset <= previousOffset) return terminal
  const buffer = offset > previousOffset ? data : terminal.buffer + data.slice(previousOffset - offset)
  return { ...terminal, buffer: buffer.slice(-65536), outputOffset: nextOffset }
}

function mergeTerminalSnapshot(snapshot: TerminalSnapshot, current?: TerminalOutput): TerminalSnapshot {
  if (!current) return snapshot
  const output = terminalOffset(current) > terminalOffset(snapshot)
    ? appendTerminalData(snapshot, current.buffer, terminalOffset(current) - current.buffer.length)
    : snapshot
  return { ...snapshot, ...output, alive: snapshot.alive && current.alive }
}

function emitTerminalData(terminal: TerminalSnapshot): void {
  for (const fn of terminalDataListeners) fn(terminal)
}

function applySettingsToDom(settings: PluginSettings | null): void {
  if (!settings || typeof document === 'undefined') return
  const root = document.documentElement
  root.style.setProperty('--aml-font-size', `${settings.uiFontSize ?? 13}px`)
  root.style.setProperty('--aml-mono-font-size', `${settings.terminalFontSize ?? 13}px`)
}

function applySnapshotChange(ev: SnapshotChange): void {
  if (ev.type === 'workflow.updated') {
    const rest = store.workflows.filter((w) => w.id !== ev.workflow.id)
    store = { ...store, workflows: [ev.workflow, ...rest].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }
  } else if (ev.type === 'job.updated') {
    const rest = store.jobs.filter((j) => j.id !== ev.job.id)
    store = { ...store, jobs: sortJobsForPanel([ev.job, ...rest]) }
  } else if (ev.type === 'job.deleted') {
    store = {
      ...store,
      jobs: store.jobs.filter((j) => j.id !== ev.jobId),
      alerts: store.alerts.filter((a) => a.jobId !== ev.jobId),
    }
  } else if (ev.type === 'job.stops.updated') {
    store = { ...store, pendingStops: ev.pendingStops }
  } else if (ev.type === 'ssh.status') {
    store = { ...store, sshStatuses: { ...store.sshStatuses, [ev.status.resourceId]: ev.status } }
  } else if (ev.type === 'settings.updated') {
    store = { ...store, settings: ev.settings }
    applySettingsToDom(ev.settings)
  }
}

function applyEvent(ev: AimlabEvent & { readonly eventSequence?: number }): void {
  // A response can overtake SSE frames already reflected in its snapshot.
  // A reconnected host may have restarted its counter.
  if (ev.type === 'ready') snapshotSequence = -1
  if (ev.type === 'ready' || ev.type === 'resource.updated') {
    if (listeners.size || pendingBootstrap || store.loaded) void refreshBootstrap()
  } else if (ev.type === 'mode.updated') {
    return
  } else if (ev.type === 'terminal.data' || ev.type === 'terminal.exit') {
    const current = store.terminals.find((terminal) => terminal.termId === ev.termId)
    const output = current ?? earlyTerminalOutput.get(ev.termId) ?? emptyTerminalOutput
    const next = ev.type === 'terminal.data'
      ? appendTerminalData(output, ev.data, ev.offset)
      : { ...output, alive: false }
    if (!current) {
      if (openingTerminals > 0) earlyTerminalOutput.set(ev.termId, next)
      return
    }
    if (next === current) return
    const terminal = { ...current, ...next }
    store = { ...store, terminals: store.terminals.map((t) => t === current ? terminal : t) }
    if (ev.type === 'terminal.data') emitTerminalData(terminal)
    else emitStore()
  } else if (ev.type === 'job.alert') {
    if (store.settings?.notifyOnJobDone !== false) {
      const id = `${ev.jobId}-${Date.now()}`
      store = {
        ...store,
        alerts: [{ id, jobId: ev.jobId, status: ev.status, title: ev.title }, ...store.alerts].slice(0, 4),
      }
      emitStore()
    }
  } else {
    if (ev.eventSequence !== undefined && ev.eventSequence <= snapshotSequence) return
    pendingBootstrap?.changes.push(ev)
    applySnapshotChange(ev)
    emitStore()
  }
}

function ensureSse(): void {
  if (eventSource || typeof EventSource === 'undefined') return
  eventSource = new EventSource('/aimlab/events')
  eventSource.onmessage = (msg) => {
    try {
      const event = JSON.parse(msg.data) as AimlabEvent & { readonly eventSequence?: number }
      applyEvent(event)
      if (event.type === 'ready' || event.type === 'mode.updated' || event.type === 'workflow.updated'
        || event.type === 'job.updated' || event.type === 'job.deleted') {
        for (const listener of composerListeners) listener(event)
      }
    } catch {}
  }
}

export function subscribeComposerEvents(listener: (event: ComposerEvent) => void): () => void {
  composerListeners.add(listener)
  ensureSse()
  return () => { composerListeners.delete(listener) }
}

export async function requestComposerMode(sessionId: string, signal: AbortSignal, enabled?: boolean): Promise<boolean> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)])
  const result = enabled === undefined
    ? await apiFetch<{ enabled?: unknown }>(`/aimlab/mode?sessionId=${encodeURIComponent(sessionId)}`, { signal: deadline, cache: 'no-store' })
    : await apiPost<{ enabled?: unknown }>('/aimlab/mode', { sessionId, enabled }, deadline)
  if (typeof result?.enabled !== 'boolean') throw new Error('Invalid AIMatterLab mode response')
  return result.enabled
}

export async function requestComposerActivity(sessionId: string, signal: AbortSignal): Promise<ComposerActivity> {
  const activity = await apiFetch<ComposerActivity>(`/aimlab/activity?sessionId=${encodeURIComponent(sessionId)}`, { signal })
  if (!Array.isArray(activity?.workflows) || !Array.isArray(activity?.jobs) || !Number.isInteger(activity?.eventSequence)) {
    throw new Error('Invalid AIMatterLab activity response')
  }
  return activity
}

export async function refreshBootstrap(sessionId?: string): Promise<void> {
  if (sessionId) activeSessionId = sessionId
  ensureSse()
  pendingBootstrap?.controller.abort()
  const request = {
    controller: new AbortController(),
    changes: [] as SequencedSnapshotChange[],
    openedTerminals: new Set<string>(),
    closedTerminals: new Set<string>(),
  }
  pendingBootstrap = request
  store = { ...store, loading: true, error: null }
  emitStore()
  try {
    const qs = activeSessionId ? `?sessionId=${encodeURIComponent(activeSessionId)}` : ''
    const data = await apiFetch<BootstrapPayload>(`/aimlab/bootstrap${qs}`, { signal: request.controller.signal })
    if (pendingBootstrap !== request) return
    const statusMap = Object.fromEntries(data.sshStatuses.map((st) => [st.resourceId, st]))
    const terminals = new Map(data.terminals
      .filter((terminal) => !request.closedTerminals.has(terminal.termId))
      .map((terminal) => [terminal.termId, mergeTerminalSnapshot(terminal, earlyTerminalOutput.get(terminal.termId))]))
    for (const current of store.terminals) {
      const snapshot = terminals.get(current.termId)
      if (snapshot) terminals.set(current.termId, mergeTerminalSnapshot(snapshot, current))
      else if (request.openedTerminals.has(current.termId)) terminals.set(current.termId, current)
    }
    store = {
      loaded: true,
      loading: false,
      error: null,
      settings: data.settings,
      skills: data.skills,
      customTools: data.customTools,
      resources: data.resources,
      sshStatuses: statusMap,
      workflows: data.workflows,
      jobs: sortJobsForPanel(data.jobs),
      pendingStops: data.pendingStops ?? [],
      terminals: [...terminals.values()],
      alerts: store.alerts,
    }
    snapshotSequence = data.eventSequence ?? -1
    applySettingsToDom(data.settings)
    for (const event of request.changes) {
      if (event.eventSequence === undefined || event.eventSequence > snapshotSequence) {
        applySnapshotChange(event)
      }
    }
    const alerts = store.settings?.notifyOnJobDone === false ? [] : store.alerts.filter((a) => store.jobs.some((j) => j.id === a.jobId))
    store = { ...store, alerts }
    for (const terminal of store.terminals) emitTerminalData(terminal)
  } catch (err) {
    if (pendingBootstrap !== request) return
    store = {
      ...store,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
  if (pendingBootstrap !== request) return
  pendingBootstrap = undefined
  emitStore()
}

export function subscribeStore(listener: () => void, sessionId?: string): () => void {
  listeners.add(listener)
  if (!store.loaded && !store.loading) {
    void refreshBootstrap(sessionId)
  } else if (sessionId && sessionId !== activeSessionId) {
    void refreshBootstrap(sessionId)
  }
  return () => { listeners.delete(listener) }
}

export function subscribeTerminalData(fn: (terminal: TerminalSnapshot) => void): () => void {
  terminalDataListeners.add(fn)
  return () => { terminalDataListeners.delete(fn) }
}

export function getStoreSnapshot(): ClientStoreState {
  return store
}

export const clientApi = {
  updateSettings: async (patch: Partial<PluginSettings>) => {
    const res = await apiPost<{ settings: PluginSettings }>('/aimlab/settings', patch)
    applySnapshotChange({ type: 'settings.updated', settings: res.settings })
    emitStore()
    return res
  },

  saveTool: (tool: ToolTemplate) =>
    apiPost<{ customTools: ToolTemplate[] }>('/aimlab/tools', { tool }),

  updateParams: (workflowId: string, nodeId: string, updates: Record<string, string | number | boolean>, expectedValues: typeof updates) =>
    apiPost<{ workflow: WorkflowRecord }>('/aimlab/workflows/params', { workflowId, nodeId, updates, expectedValues }),

  readConcreteFile: (workflowId: string, nodeId: string, fileId: string) =>
    apiFetch<{ file: { id: string; label: string; relativePath: string; sha256: string }; content: string }>(
      `/aimlab/workflows/file?workflowId=${encodeURIComponent(workflowId)}&nodeId=${encodeURIComponent(nodeId)}&fileId=${encodeURIComponent(fileId)}`,
    ),

  saveConcreteFile: (workflowId: string, nodeId: string, fileId: string, content: string, expectedSha256?: string) =>
    apiPost<{ workflow: WorkflowRecord }>('/aimlab/workflows/file', { workflowId, nodeId, fileId, content, expectedSha256 }),

  syncFromDisk: (workflowId: string, nodeId?: string) =>
    apiPost<{ workflow: WorkflowRecord }>('/aimlab/workflows/sync', { workflowId, nodeId }),

  addAnnotation: (payload: {
    workflowId: string
    scope: 'workflow' | 'node' | 'param'
    nodeId?: string
    paramKey?: string
    text: string
    status?: 'open' | 'sent' | 'resolved'
  }) => apiPost<{ workflow: WorkflowRecord; annotation: { id: string } }>('/aimlab/workflows/annotate', payload),

  markAnnotationSent: (workflowId: string, annotationId: string) =>
    apiPost<{ workflow: WorkflowRecord }>('/aimlab/workflows/annotation-sent', { workflowId, annotationId }),

  submitJob: (payload: Record<string, unknown>) =>
    apiPost<{ job: JobRecord }>('/aimlab/jobs/submit', payload),

  markJobViewed: (jobId: string) =>
    apiPost<{ job: JobRecord }>('/aimlab/jobs/view', { jobId }),

  controlJob: (jobId: string, action: 'cancel' | 'ack_error' | 'retry' | 'reconcile', nodeId?: string) =>
    apiPost<{ job: JobRecord }>('/aimlab/jobs/control', { jobId, action, nodeId }),

  deleteJob: async (jobId: string) => {
    const out = await apiPost<{
      deleted: boolean
      jobId: string
      wasActive: boolean
      backgroundStopQueued: boolean
      pendingStops: PendingJobStop[]
    }>('/aimlab/jobs/delete', { jobId })
    if (out.deleted) {
      applySnapshotChange({ type: 'job.deleted', jobId })
      if (out.pendingStops) applySnapshotChange({ type: 'job.stops.updated', pendingStops: out.pendingStops })
      emitStore()
    }
    return out
  },

  inspectJobLogs: (jobId: string, nodeId?: string, tail = 200) =>
    apiFetch<{ stdout: string; stderr: string; files: string[] }>(
      `/aimlab/jobs/logs?jobId=${encodeURIComponent(jobId)}${nodeId ? `&nodeId=${encodeURIComponent(nodeId)}` : ''}&tail=${tail}`,
    ),

  sampleJobPlot: (jobId: string, file: string, nodeId?: string) =>
    apiFetch<{ fileName: string; columns: string[]; points: number[][] }>(
      `/aimlab/jobs/plot?jobId=${encodeURIComponent(jobId)}&file=${encodeURIComponent(file)}${nodeId ? `&nodeId=${encodeURIComponent(nodeId)}` : ''}`,
    ),

  saveResource: (payload: Record<string, unknown>) =>
    apiPost<{ resource: ResourceRecord; status: ResourceStatusSnapshot }>('/aimlab/resources', payload),

  deleteResource: (resourceId: string) =>
    apiPost<{ deleted: boolean }>('/aimlab/resources/delete', { resourceId }),

  probeResource: async (resourceId: string) => {
    const out = await apiPost<{ resource: ResourceRecord; probe: ClusterProbeResult }>('/aimlab/resources/probe', { resourceId })
    await refreshBootstrap(activeSessionId)
    return out
  },

  checkSsh: (resourceId: string) =>
    apiPost<{ status: ResourceStatusSnapshot }>('/aimlab/ssh/check', { resourceId }),

  activateRelay: async (resourceId: string) => {
    const input = store.terminals
      .filter((terminal) => terminal.resourceId === resourceId && terminal.kind === 'ssh-login' && terminal.alive)
      .map((terminal) => terminalInputQueues.get(terminal.termId))
    try {
      await Promise.all(input)
    } catch {
      throw new Error('终端输入发送失败，请确认登录状态后再转交连接。')
    }
    const out = await apiPost<{ activated: true; status: ResourceStatusSnapshot }>('/aimlab/ssh/activate', { resourceId })
    await refreshBootstrap(activeSessionId)
    return out
  },

  disconnectSsh: (resourceId: string) =>
    apiPost<{ status: ResourceStatusSnapshot }>('/aimlab/ssh/disconnect', { resourceId }),

  transferFile: (resourceId: string, direction: 'upload' | 'download', localPath: string, remotePath: string,
    onProgress?: (value: TransferProgress) => void) =>
    apiFetch<{ ok: true; bytes?: number; method: string }>('/aimlab/ssh/transfer', {
      method: 'POST', headers: onProgress ? { accept: 'application/x-ndjson' } : {},
      body: JSON.stringify({ resourceId, direction, localPath, remotePath }),
    }, onProgress),

  openTerminal: async (kind: 'local' | 'ssh-login' | 'ssh-shell', resourceId: string) => {
    ensureSse()
    openingTerminals++
    try {
      const previousStatus = store.sshStatuses[resourceId]
      const out = await apiPost<{ terminal: TerminalSnapshot; status?: ResourceStatusSnapshot }>('/aimlab/terminals/open', { kind, resourceId })
      const { termId } = out.terminal
      const current = store.terminals.find((terminal) => terminal.termId === termId)
      const buffered = mergeTerminalSnapshot(out.terminal, earlyTerminalOutput.get(termId))
      const terminal = mergeTerminalSnapshot(buffered, current)
      const status = store.sshStatuses[resourceId] === previousStatus ? out.status : undefined
      pendingBootstrap?.openedTerminals.add(termId)
      earlyTerminalOutput.delete(termId)
      store = {
        ...store,
        terminals: [...store.terminals.filter((t) => t.termId !== termId), terminal],
        sshStatuses: status ? { ...store.sshStatuses, [status.resourceId]: status } : store.sshStatuses,
      }
      emitTerminalData(terminal)
      emitStore()
      return terminal
    } finally {
      if (--openingTerminals === 0) earlyTerminalOutput.clear()
    }
  },

  sendTerminalInput,

  resizeTerminal: (termId: string, cols: number, rows: number) =>
    apiPost('/aimlab/terminals/resize', { termId, cols, rows }),

  closeTerminal: async (termId: string) => {
    await apiPost('/aimlab/terminals/close', { termId })
    pendingBootstrap?.openedTerminals.delete(termId)
    pendingBootstrap?.closedTerminals.add(termId)
    store = { ...store, terminals: store.terminals.filter((t) => t.termId !== termId) }
    emitStore()
  },
}

// Check the destination session just before dispatch. A concurrent switch off
// overrides an older GET response. Never retry a possibly delivered message.
export async function sendPromptToSession(
  ctx: ClientContext,
  sessionId: string | undefined,
  text: string,
): Promise<string | null> {
  if (!sessionId) return '未找到当前会话，未发送给 Agent。'
  const controller = new AbortController()
  const unsubscribe = subscribeComposerEvents((event) => {
    if (event.type === 'mode.updated' && event.sessionId === sessionId && !event.enabled) controller.abort()
  })
  const disabled = '未发送给 Agent。请先在当前会话的对话栏启用 AIMatterLab。'
  try {
    if (!await requestComposerMode(sessionId, controller.signal) || controller.signal.aborted) return disabled
  } catch {
    return controller.signal.aborted ? disabled : '无法确认 AIMatterLab 是否已启用，未发送给 Agent。请在对话栏检查模式。'
  } finally {
    unsubscribe()
  }
  try {
    const scope = ctx.sessions?.scope?.(sessionId)
    const conv = scope?.get?.<{ send?: (msg: string) => Promise<void> }>('conversation')
    if (typeof conv?.send !== 'function') return '当前会话无法自动发送，请在对话栏告知 Agent。'
    await conv.send(text)
    return null
  } catch {
    return '未能确认 Agent 是否收到消息，请先检查当前会话。'
  }
}
