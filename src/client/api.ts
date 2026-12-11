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
  ToolTemplate,
  WorkflowRecord,
} from '../shared/types.ts'
import type { ClientContext } from './runtime.ts'

export interface TerminalSnapshot {
  readonly termId: string
  readonly kind: 'local' | 'ssh-login' | 'ssh-shell'
  readonly resourceId: string
  readonly title: string
  readonly buffer: string
  readonly alive: boolean
  readonly outputOffset?: number
}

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

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string; fileId?: string }
  if (!res.ok) {
    throw new ApiError(data.error || `HTTP ${res.status}`, res.status, { code: data.code, fileId: data.fileId })
  }
  return data as T
}

function sendTerminalInput(termId: string, data: string): Promise<void> {
  const previous = terminalInputQueues.get(termId) ?? Promise.resolve()
  const pending = previous.then(async () => {
    await apiFetch('/aimlab/terminals/input', { method: 'POST', body: JSON.stringify({ termId, data }) })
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
  const result = enabled === undefined
    ? await apiFetch<{ enabled?: unknown }>(`/aimlab/mode?sessionId=${encodeURIComponent(sessionId)}`, { signal })
    : await apiFetch<{ enabled?: unknown }>('/aimlab/mode', {
        method: 'POST', signal, body: JSON.stringify({ sessionId, enabled }),
      })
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
    const statusMap: Record<string, ResourceStatusSnapshot> = {}
    for (const st of data.sshStatuses) statusMap[st.resourceId] = st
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
    applySettingsToDom(data.settings)
    for (const event of request.changes) {
      if (event.eventSequence === undefined || data.eventSequence === undefined || event.eventSequence > data.eventSequence) {
        applySnapshotChange(event)
      }
    }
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
    const res = await apiFetch<{ settings: PluginSettings }>('/aimlab/settings', {
      method: 'POST',
      body: JSON.stringify(patch),
    })
    store = { ...store, settings: res.settings }
    applySettingsToDom(res.settings)
    emitStore()
    return res
  },

  saveTool: (tool: ToolTemplate) =>
    apiFetch<{ customTools: ToolTemplate[] }>('/aimlab/tools', { method: 'POST', body: JSON.stringify({ tool }) }),

  updateParams: (workflowId: string, nodeId: string, updates: Record<string, string | number | boolean>) =>
    apiFetch<{ workflow: WorkflowRecord }>('/aimlab/workflows/params', {
      method: 'POST',
      body: JSON.stringify({ workflowId, nodeId, updates }),
    }),

  readConcreteFile: (workflowId: string, nodeId: string, fileId: string) =>
    apiFetch<{ file: { id: string; label: string; relativePath: string; sha256: string }; content: string }>(
      `/aimlab/workflows/file?workflowId=${encodeURIComponent(workflowId)}&nodeId=${encodeURIComponent(nodeId)}&fileId=${encodeURIComponent(fileId)}`,
    ),

  saveConcreteFile: (workflowId: string, nodeId: string, fileId: string, content: string, expectedSha256?: string) =>
    apiFetch<{ workflow: WorkflowRecord }>('/aimlab/workflows/file', {
      method: 'POST',
      body: JSON.stringify({ workflowId, nodeId, fileId, content, expectedSha256 }),
    }),

  syncFromDisk: (workflowId: string, nodeId?: string) =>
    apiFetch<{ workflow: WorkflowRecord }>('/aimlab/workflows/sync', {
      method: 'POST',
      body: JSON.stringify({ workflowId, nodeId }),
    }),

  addAnnotation: (payload: {
    workflowId: string
    scope: 'workflow' | 'node' | 'param'
    nodeId?: string
    paramKey?: string
    text: string
    status?: 'open' | 'sent' | 'resolved'
  }) => apiFetch<{ workflow: WorkflowRecord }>('/aimlab/workflows/annotate', { method: 'POST', body: JSON.stringify(payload) }),

  submitJob: (payload: Record<string, unknown>) =>
    apiFetch<{ job: JobRecord }>('/aimlab/jobs/submit', { method: 'POST', body: JSON.stringify(payload) }),

  markJobViewed: (jobId: string) =>
    apiFetch<{ job: JobRecord }>('/aimlab/jobs/view', { method: 'POST', body: JSON.stringify({ jobId }) }),

  controlJob: (jobId: string, action: 'cancel' | 'ack_error' | 'retry' | 'reconcile', nodeId?: string) =>
    apiFetch<{ job: JobRecord }>('/aimlab/jobs/control', { method: 'POST', body: JSON.stringify({ jobId, action, nodeId }) }),

  deleteJob: async (jobId: string) => {
    const out = await apiFetch<{
      deleted: boolean
      jobId: string
      wasActive: boolean
      backgroundStopQueued: boolean
      pendingStops: PendingJobStop[]
    }>('/aimlab/jobs/delete', { method: 'POST', body: JSON.stringify({ jobId }) })
    if (out.deleted) {
      store = {
        ...store,
        jobs: store.jobs.filter((j) => j.id !== jobId),
        alerts: store.alerts.filter((a) => a.jobId !== jobId),
        pendingStops: out.pendingStops ?? store.pendingStops,
      }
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
    apiFetch<{ resource: ResourceRecord; status: ResourceStatusSnapshot }>('/aimlab/resources', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteResource: (resourceId: string) =>
    apiFetch<{ deleted: boolean }>('/aimlab/resources/delete', { method: 'POST', body: JSON.stringify({ resourceId }) }),

  probeResource: async (resourceId: string) => {
    const out = await apiFetch<{ resource: ResourceRecord; probe: ClusterProbeResult }>('/aimlab/resources/probe', {
      method: 'POST',
      body: JSON.stringify({ resourceId }),
    })
    await refreshBootstrap(activeSessionId)
    return out
  },

  checkSsh: (resourceId: string) =>
    apiFetch<{ status: ResourceStatusSnapshot }>('/aimlab/ssh/check', { method: 'POST', body: JSON.stringify({ resourceId }) }),

  activateRelay: async (resourceId: string) => {
    const input = store.terminals
      .filter((terminal) => terminal.resourceId === resourceId && terminal.kind === 'ssh-login' && terminal.alive)
      .map((terminal) => terminalInputQueues.get(terminal.termId))
    try {
      await Promise.all(input)
    } catch {
      throw new Error('终端输入发送失败，请确认登录状态后再转交连接。')
    }
    const out = await apiFetch<{ activated: true; status: ResourceStatusSnapshot }>('/aimlab/ssh/activate', {
      method: 'POST',
      body: JSON.stringify({ resourceId }),
    })
    await refreshBootstrap(activeSessionId)
    return out
  },

  disconnectSsh: (resourceId: string) =>
    apiFetch<{ status: ResourceStatusSnapshot }>('/aimlab/ssh/disconnect', { method: 'POST', body: JSON.stringify({ resourceId }) }),

  transferFile: (resourceId: string, direction: 'upload' | 'download', localPath: string, remotePath: string) =>
    apiFetch<{ ok: true; bytes?: number; method: string }>('/aimlab/ssh/transfer', {
      method: 'POST',
      body: JSON.stringify({ resourceId, direction, localPath, remotePath }),
    }),

  openTerminal: async (kind: 'local' | 'ssh-login' | 'ssh-shell', resourceId: string) => {
    ensureSse()
    openingTerminals++
    try {
      const previousStatus = store.sshStatuses[resourceId]
      const out = await apiFetch<{ terminal: TerminalSnapshot; status?: ResourceStatusSnapshot }>('/aimlab/terminals/open', {
        method: 'POST',
        body: JSON.stringify({ kind, resourceId }),
      })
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
    apiFetch('/aimlab/terminals/resize', { method: 'POST', body: JSON.stringify({ termId, cols, rows }) }),

  closeTerminal: async (termId: string) => {
    await apiFetch('/aimlab/terminals/close', { method: 'POST', body: JSON.stringify({ termId }) })
    pendingBootstrap?.openedTerminals.delete(termId)
    pendingBootstrap?.closedTerminals.add(termId)
    store = { ...store, terminals: store.terminals.filter((t) => t.termId !== termId) }
    emitStore()
  },
}

export async function sendPromptToSession(
  ctx: ClientContext,
  sessionId: string | undefined,
  text: string,
): Promise<boolean> {
  if (!sessionId || !ctx.sessions?.scope) return false
  try {
    const scope = ctx.sessions.scope(sessionId)
    const conv = scope?.get?.<{ send?: (msg: string) => Promise<void> }>('conversation')
    if (conv && typeof conv.send === 'function') {
      await conv.send(text)
      return true
    }
  } catch {
    return false
  }
  return false
}
