import type {
  AimlabEvent,
  JobRecord,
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

export interface BootstrapPayload {
  readonly settings: PluginSettings
  readonly skills: ReadonlyArray<{ readonly name: string; readonly description: string }>
  readonly customTools: readonly ToolTemplate[]
  readonly resources: readonly ResourceRecord[]
  readonly sshStatuses: readonly ResourceStatusSnapshot[]
  readonly workflows: readonly WorkflowRecord[]
  readonly jobs: readonly JobRecord[]
  readonly terminals: readonly TerminalSnapshot[]
}

export interface ClientStoreState {
  readonly loaded: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly settings: PluginSettings | null
  readonly skills: ReadonlyArray<{ readonly name: string; readonly description: string }>
  readonly customTools: readonly ToolTemplate[]
  readonly resources: readonly ResourceRecord[]
  readonly sshStatuses: Readonly<Record<string, ResourceStatusSnapshot>>
  readonly workflows: readonly WorkflowRecord[]
  readonly jobs: readonly JobRecord[]
  readonly terminals: readonly TerminalSnapshot[]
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
  terminals: [],
}

const listeners = new Set<() => void>()
const terminalDataListeners = new Set<(termId: string, data: string) => void>()
let eventSource: EventSource | null = null
let activeSessionId: string | undefined

function emitStore(): void {
  for (const fn of listeners) fn()
}

function sortJobsClient(jobs: readonly JobRecord[]): JobRecord[] {
  const tier = (j: JobRecord): number => {
    if (j.status === 'completed' && j.needsAttention && !j.lastViewedAt) return 0
    if ((j.status === 'failed' || j.status === 'unknown') && !j.errorHandled) return 0
    if (j.status === 'running' || j.status === 'queued' || j.status === 'submitting' || j.status === 'pending') return 1
    return 2
  }
  return [...jobs].sort((a, b) => {
    const td = tier(a) - tier(b)
    if (td !== 0) return td
    if (td === 0 && tier(a) === 0) {
      const ae = a.status === 'failed' || a.status === 'unknown' ? 0 : 1
      const be = b.status === 'failed' || b.status === 'unknown' ? 0 : 1
      if (ae !== be) return ae - be
    }
    return b.submittedAt.localeCompare(a.submittedAt)
  })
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

function applyEvent(ev: AimlabEvent): void {
  if (ev.type === 'workflow.updated') {
    const rest = store.workflows.filter((w) => w.id !== ev.workflow.id)
    store = { ...store, workflows: [ev.workflow, ...rest].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }
    emitStore()
  } else if (ev.type === 'job.updated') {
    const rest = store.jobs.filter((j) => j.id !== ev.job.id)
    store = { ...store, jobs: sortJobsClient([ev.job, ...rest]) }
    emitStore()
  } else if (ev.type === 'ssh.status') {
    store = { ...store, sshStatuses: { ...store.sshStatuses, [ev.status.resourceId]: ev.status } }
    emitStore()
  } else if (ev.type === 'settings.updated') {
    store = { ...store, settings: ev.settings }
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
      applyEvent(JSON.parse(msg.data) as AimlabEvent)
    } catch {}
  }
  eventSource.onerror = () => {
    // EventSource auto-reconnects; keep quiet.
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
      jobs: sortJobsClient(data.jobs),
      terminals: data.terminals,
    }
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

export function subscribeTerminalData(fn: (termId: string, data: string) => void): () => void {
  terminalDataListeners.add(fn)
  return () => { terminalDataListeners.delete(fn) }
}

export function getStoreSnapshot(): ClientStoreState {
  return store
}

export const clientApi = {
  updateSettings: (patch: Partial<PluginSettings>) =>
    apiFetch<{ settings: PluginSettings }>('/aimlab/settings', { method: 'POST', body: JSON.stringify(patch) }),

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

  checkSsh: (resourceId: string) =>
    apiFetch<{ status: ResourceStatusSnapshot }>('/aimlab/ssh/check', { method: 'POST', body: JSON.stringify({ resourceId }) }),

  disconnectSsh: (resourceId: string) =>
    apiFetch<{ status: ResourceStatusSnapshot }>('/aimlab/ssh/disconnect', { method: 'POST', body: JSON.stringify({ resourceId }) }),

  transferFile: (resourceId: string, direction: 'upload' | 'download', localPath: string, remotePath: string) =>
    apiFetch<{ ok: true; bytes?: number; method: string }>('/aimlab/ssh/transfer', {
      method: 'POST',
      body: JSON.stringify({ resourceId, direction, localPath, remotePath }),
    }),

  openTerminal: async (kind: 'local' | 'ssh-login' | 'ssh-shell', resourceId: string) => {
    const out = await apiFetch<{ terminal: TerminalSnapshot }>('/aimlab/terminals/open', {
      method: 'POST',
      body: JSON.stringify({ kind, resourceId }),
    })
    store = { ...store, terminals: [...store.terminals.filter((t) => t.termId !== out.terminal.termId), out.terminal] }
    emitStore()
    return out.terminal
  },

  sendTerminalInput: (termId: string, data: string) =>
    apiFetch('/aimlab/terminals/input', { method: 'POST', body: JSON.stringify({ termId, data }) }),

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
