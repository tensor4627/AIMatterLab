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
}

export interface ClientSkillSummary {
  readonly name: string
  readonly description: string
  readonly source?: 'bundled' | 'user'
  readonly kind?: 'cluster' | 'tool' | 'workflow'
}

export interface BootstrapPayload {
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
type WorkflowActivityEvent = Extract<AimlabEvent, { type: 'ready' | 'workflow.updated' | 'job.updated' | 'job.deleted' | 'ssh.status' }>
  | { readonly type: 'disconnected' }
const workflowActivityListeners = new Set<(event: WorkflowActivityEvent) => void>()
const terminalDataListeners = new Set<(termId: string, data: string) => void>()
const terminalInputQueues = new Map<string, Promise<void>>()
let eventSource: EventSource | null = null
let activeSessionId: string | undefined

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
  // A failed write is ambiguous. Stop already queued input, including Enter.
  const clearQueue = () => {
    if (terminalInputQueues.get(termId) === pending) terminalInputQueues.delete(termId)
  }
  void pending.then(clearQueue, clearQueue)
  return pending
}

function applySettingsToDom(settings: PluginSettings | null): void {
  if (!settings || typeof document === 'undefined') return
  const root = document.documentElement
  root.style.setProperty('--aml-font-size', `${settings.uiFontSize ?? 13}px`)
  root.style.setProperty('--aml-mono-font-size', `${settings.terminalFontSize ?? 13}px`)
}

function applyEvent(ev: AimlabEvent): void {
  if (ev.type === 'workflow.updated') {
    const rest = store.workflows.filter((w) => w.id !== ev.workflow.id)
    store = { ...store, workflows: [ev.workflow, ...rest].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }
    emitStore()
  } else if (ev.type === 'job.updated') {
    const rest = store.jobs.filter((j) => j.id !== ev.job.id)
    store = { ...store, jobs: sortJobsForPanel([ev.job, ...rest]) }
    emitStore()
  } else if (ev.type === 'job.deleted') {
    store = {
      ...store,
      jobs: store.jobs.filter((j) => j.id !== ev.jobId),
      alerts: store.alerts.filter((a) => a.jobId !== ev.jobId),
    }
    emitStore()
  } else if (ev.type === 'job.stops.updated') {
    store = { ...store, pendingStops: ev.pendingStops }
    emitStore()
  } else if (ev.type === 'job.alert') {
    if (store.settings?.notifyOnJobDone !== false) {
      const id = `${ev.jobId}-${Date.now()}`
      store = {
        ...store,
        alerts: [{ id, jobId: ev.jobId, status: ev.status, title: ev.title }, ...store.alerts].slice(0, 4),
      }
      emitStore()
    }
  } else if (ev.type === 'ssh.status') {
    store = { ...store, sshStatuses: { ...store.sshStatuses, [ev.status.resourceId]: ev.status } }
    emitStore()
  } else if (ev.type === 'settings.updated') {
    store = { ...store, settings: ev.settings }
    applySettingsToDom(ev.settings)
    emitStore()
  } else if (ev.type === 'resource.updated') {
    void refreshBootstrap(activeSessionId)
  } else if (ev.type === 'terminal.data') {
    store = {
      ...store,
      terminals: store.terminals.map((t) =>
        t.termId === ev.termId ? { ...t, buffer: (t.buffer + ev.data).slice(-65536) } : t,
      ),
    }
    for (const fn of terminalDataListeners) fn(ev.termId, ev.data)
  } else if (ev.type === 'terminal.exit') {
    store = {
      ...store,
      terminals: store.terminals.map((t) => (t.termId === ev.termId ? { ...t, alive: false } : t)),
    }
    emitStore()
  }
}

function ensureSse(): void {
  if (eventSource || typeof EventSource === 'undefined') return
  eventSource = new EventSource('/aimlab/events')
  eventSource.onmessage = (msg) => {
    try {
      const event = JSON.parse(msg.data) as AimlabEvent
      applyEvent(event)
      if (event.type === 'ready' || event.type === 'workflow.updated' || event.type === 'job.updated' || event.type === 'job.deleted' || event.type === 'ssh.status') {
        for (const listener of workflowActivityListeners) listener(event)
      }
    } catch {}
  }
  eventSource.onerror = () => {
    // EventSource auto-reconnects. The session pill retains the last snapshot without animation.
    for (const listener of workflowActivityListeners) listener({ type: 'disconnected' })
  }
}

export async function refreshBootstrap(sessionId?: string): Promise<void> {
  if (sessionId) activeSessionId = sessionId
  ensureSse()
  store = { ...store, loading: true, error: null }
  emitStore()
  try {
    const qs = activeSessionId ? `?sessionId=${encodeURIComponent(activeSessionId)}` : ''
    const data = await apiFetch<BootstrapPayload>(`/aimlab/bootstrap${qs}`)
    const statusMap: Record<string, ResourceStatusSnapshot> = {}
    for (const st of data.sshStatuses) statusMap[st.resourceId] = st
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
      terminals: data.terminals,
      alerts: store.alerts,
    }
    applySettingsToDom(data.settings)
  } catch (err) {
    store = {
      ...store,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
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

// Composer state uses the same SSE stream but does not change the panel store's active session.
export function subscribeWorkflowActivity(listener: (event: WorkflowActivityEvent) => void): () => void {
  workflowActivityListeners.add(listener)
  ensureSse()
  if (!eventSource || eventSource.readyState !== EventSource.OPEN) listener({ type: 'disconnected' })
  return () => { workflowActivityListeners.delete(listener) }
}

export function subscribeTerminalData(fn: (termId: string, data: string) => void): () => void {
  terminalDataListeners.add(fn)
  return () => { terminalDataListeners.delete(fn) }
}

export function getStoreSnapshot(): ClientStoreState {
  return store
}

async function readModeResponse(query: string, init?: RequestInit): Promise<boolean> {
  const result = await apiFetch<{ enabled?: unknown }>(`/aimlab/mode${query}`, init)
  if (typeof result?.enabled !== 'boolean') throw new Error('Invalid AIMatterLab mode response')
  return result.enabled
}

export const clientApi = {
  getSessionMode: (sessionId: string, signal: AbortSignal) =>
    readModeResponse(`?sessionId=${encodeURIComponent(sessionId)}`, { signal }),

  setSessionMode: (sessionId: string, enabled: boolean, signal: AbortSignal) =>
    readModeResponse('', { method: 'POST', signal, body: JSON.stringify({ sessionId, enabled }) }),

  getSessionWorkflowActivity: async (sessionId: string, signal: AbortSignal) => {
    const query = `?sessionId=${encodeURIComponent(sessionId)}`
    const [{ workflows }, { jobs, sshStatuses }] = await Promise.all([
      apiFetch<{ workflows: WorkflowRecord[] }>(`/aimlab/workflows${query}`, { signal }),
      apiFetch<{ jobs: JobRecord[]; sshStatuses?: ResourceStatusSnapshot[] }>(`/aimlab/jobs${query}`, { signal }),
    ])
    return {
      workflows: workflows.filter((workflow) => workflow.sessionId === sessionId),
      jobs: jobs.filter((job) => job.sessionId === sessionId && job.kind === 'workflow'),
      sshStatuses: new Map((sshStatuses ?? []).map((state) => [state.resourceId, state.state])),
    }
  },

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
    const out = await apiFetch<{ terminal: TerminalSnapshot; status?: ResourceStatusSnapshot }>('/aimlab/terminals/open', {
      method: 'POST',
      body: JSON.stringify({ kind, resourceId }),
    })
    // Recover the login state from the same reply as the terminal. It may
    // have been opened before the SSE connection was ready to receive it.
    store = {
      ...store,
      terminals: [...store.terminals.filter((t) => t.termId !== out.terminal.termId), out.terminal],
      sshStatuses: out.status ? { ...store.sshStatuses, [out.status.resourceId]: out.status } : store.sshStatuses,
    }
    emitStore()
    return out.terminal
  },

  sendTerminalInput,

  resizeTerminal: (termId: string, cols: number, rows: number) =>
    apiFetch('/aimlab/terminals/resize', { method: 'POST', body: JSON.stringify({ termId, cols, rows }) }),

  closeTerminal: async (termId: string) => {
    await apiFetch('/aimlab/terminals/close', { method: 'POST', body: JSON.stringify({ termId }) })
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
