import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  AimlabEvent,
  JobNodeState,
  JobRecord,
  JobStatus,
  PendingJobStop,
  ResourceRecord,
  SchedulerKind,
  SlurmOptions,
  WorkflowNode,
  WorkflowRecord,
} from '../shared/types.ts'
import type { StateDatabase } from '../storage/db.ts'
import { hasLiveDependent, isException, isJobInProgress, mayStillRun } from '../shared/job-sort.ts'
import { normalizeSlurmOptions } from '../shared/slurm.ts'
import { remotePathQuote, shellQuote, type SshManager } from '../ssh/transport.ts'
import { nodeFolder } from '../workflows/service.ts'
import { safeResolveContained, topoSortNodes } from '../workflows/concrete-sync.ts'
import {
  buildBatchedDagSubmitCommand,
  buildBatchedPollCommand,
  buildLsfHeader,
  buildRunWrapperScript,
  buildPowerShellScript,
  buildSlurmHeader,
  buildStopJobCommand,
  parseBatchedPollOutput,
  parseExitUpdate,
  parseReconcileOutput,
  resolveSchedulerDefaults,
} from './scripts.ts'

export { isJobInProgress }

function isLocalPid(pid?: string): pid is string {
  return !!pid && /^[1-9]\d*$/.test(pid) && Number.isSafeInteger(Number(pid))
}

function killLocalProcessTree(pidStr?: string): void {
  if (!isLocalPid(pidStr)) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', pidStr, '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    } catch {}
  } else {
    try {
      process.kill(-Number(pidStr), 'SIGKILL')
      return
    } catch {}
  }
  try { process.kill(Number(pidStr)) } catch {}
}

export interface SubmitJobInput extends SlurmOptions {
  readonly sessionId: string
  readonly kind: 'single' | 'workflow' | 'custom'
  readonly title?: string
  readonly workflowId?: string
  readonly resourceId?: string
  readonly command?: string
  readonly workDir?: string
}

function checkSlurmTargets(options: SlurmOptions, resources: readonly ResourceRecord[]): void {
  if (!options.qos && !Object.keys(options.slurmOptions ?? {}).length) return
  if (!resources.some((resource) => resource.kind === 'ssh' && resource.scheduler === 'slurm')) {
    throw new Error('仅 Slurm 作业可设置 qos 或 slurmOptions')
  }
}

function inputPath(dir: string, name: string): string {
  const dest = safeResolveContained(dir, name)
  if (/^(?:\.aimlab-(?:exit\.json|check\.ps1|run\.(?:ps1|sh))|stdout\.log|stderr\.log)$/i.test(relative(dir, dest))) {
    throw new Error('输入文件与作业运行文件同名，请重命名 ' + name)
  }
  return dest
}

function workflowParents(wf: WorkflowRecord): Map<string, string[]> {
  const parents = new Map(wf.nodes.map((node) => [node.id, [] as string[]]))
  for (const edge of wf.edges) parents.get(edge.toNodeId)?.push(edge.fromNodeId)
  return parents
}

// A queued afterok child of a failed node can remain in the scheduler indefinitely.
// Check for a runnable frontier, not just the presence of pending or queued nodes.
function canAdvance(nodes: readonly JobNodeState[]): boolean {
  const completed = new Set(nodes.filter((n) => n.status === 'completed').map((n) => n.nodeId))
  return nodes.some((n) => n.status === 'running' || n.status === 'submitting' ||
    ((n.status === 'pending' || n.status === 'queued') &&
      (n.parentNodeIds?.every((id) => completed.has(id)) ?? n.status === 'queued')))
}

export function aggregateWorkflowJobStatus(nodes: readonly JobNodeState[]): {
  readonly status: JobStatus
  readonly errorSummary?: string
} {
  if (nodes.length === 0) return { status: 'failed', errorSummary: 'No executable nodes' }
  if (nodes.every((n) => n.status === 'completed')) return { status: 'completed' }
  const failed = nodes.find((n) => n.status === 'failed')
  const unknown = nodes.find((n) => n.status === 'unknown')
  if (failed && canAdvance(nodes)) {
    return { status: 'partial_failed', errorSummary: `${failed.label}: ${failed.errorSummary || 'failed'}` }
  }
  if (unknown) return { status: 'unknown', errorSummary: `${unknown.label}: ${unknown.errorSummary || 'unknown state'}` }
  if (failed) return { status: 'failed', errorSummary: `${failed.label}: ${failed.errorSummary || 'failed'}` }
  if (nodes.some((n) => n.status === 'cancelled') && !nodes.some(observesNode) && !canAdvance(nodes)) {
    return { status: 'cancelled' }
  }
  if (nodes.some((n) => n.status === 'running')) return { status: 'running' }
  if (nodes.some((n) => n.status === 'queued')) return { status: 'queued' }
  if (nodes.some((n) => n.status === 'submitting')) return { status: 'submitting' }
  return { status: 'pending' }
}

function isProcessAliveLocal(pidStr?: string): boolean {
  if (!isLocalPid(pidStr)) return false
  try {
    process.kill(Number(pidStr), 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function observesNode(node: JobNodeState): boolean {
  return node.status === 'running' || node.status === 'queued'
}

const ARRIVAL_UNCONFIRMED = '已请求取消，等待确认作业停止'

export class JobService {
  readonly db: StateDatabase
  private readonly ssh: SshManager
  private readonly emit: (ev: AimlabEvent) => void
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimerAt = Number.POSITIVE_INFINITY
  private pollingInFlight = false
  private readonly reconnects = new Set<string>()
  private stoppingInFlight = false
  private disposed = false
  private readonly dispatchingRemoteJobs = new Set<string>()
  private readonly advancingJobs = new Set<string>()
  private readonly pollSchedule = new Map<string, { nextAt: number; failures: number }>()
  private readonly stopSchedule = new Map<string, { nextAt: number; failures: number }>()

  constructor(db: StateDatabase, ssh: SshManager, emit: (ev: AimlabEvent) => void) {
    this.db = db
    this.ssh = ssh
    this.emit = emit
    // An in-memory submission will never resume after a process restart.
    // Older same-resource workflows could also leave all nodes pending here.
    for (const job of this.db.listJobs()) {
      if (job.cancelRequestedAt) continue
      const nodeWasSubmitting = job.nodes.some((node) => node.status === 'submitting')
      if (!nodeWasSubmitting && job.status !== 'submitting') {
        // Upgrade pre-snapshot workflows without submitting or stopping anything.
        if (job.kind !== 'workflow' || !job.nodes.some((n) => n.status === 'running' || n.status === 'queued' || n.status === 'pending')) continue
        const wf = job.workflowId && job.nodes.some((n) => !n.parentNodeIds) ? this.db.getWorkflow(job.workflowId) : null
        const parents = wf?.sessionId === job.sessionId ? workflowParents(wf) : null
        const nodes = parents ? job.nodes.map((n) => ({ ...n, parentNodeIds: n.parentNodeIds ?? parents.get(n.nodeId) })) : job.nodes
        const status = job.status === 'failed' ? aggregateWorkflowJobStatus(nodes).status : job.status
        if (parents || status !== job.status) this.db.upsertJob({ ...job, nodes, status })
        continue
      }
      const errorSummary = '进程退出前未确认提交回执，请先核对作业状态'
      const nodes = job.nodes.map((node): JobNodeState =>
        node.status === 'submitting' || (!nodeWasSubmitting && node.status === 'pending')
          ? { ...node, status: 'unknown', errorSummary } : node,
      )
      this.db.upsertJob({
        ...job,
        status: aggregateWorkflowJobStatus(nodes).status,
        errorSummary,
        needsAttention: true,
        errorHandled: false,
        nodes,
        updatedAt: new Date().toISOString(),
      })
    }
  }

  startMonitor(): void {
    if (this.disposed || this.pollingInFlight) return
    const now = Date.now()
    const active = new Map<string, boolean>()
    for (const job of this.db.listJobs()) {
      if (job.cancelRequestedAt) continue
      for (const node of job.nodes) {
        if (!observesNode(node)) continue
        active.set(node.resourceId, active.get(node.resourceId) === true || node.status === 'running')
      }
    }
    const stops = new Set(this.db.listPendingJobStops().map((stop) => stop.resourceId))
    for (const id of this.pollSchedule.keys()) if (!active.has(id)) this.pollSchedule.delete(id)
    for (const id of this.stopSchedule.keys()) if (!stops.has(id)) this.stopSchedule.delete(id)
    if (!active.size && !stops.size) {
      if (this.pollTimer) clearTimeout(this.pollTimer)
      this.pollTimer = null
      return
    }

    let nextAt = Number.POSITIVE_INFINITY
    for (const [id, running] of active) {
      if (this.db.getResource(id)?.kind === 'ssh') {
        let due = this.pollSchedule.get(id)?.nextAt
        if (due === undefined) due = this.setResourceSchedule(this.pollSchedule, id, running, true)
        nextAt = Math.min(nextAt, due)
      } else {
        nextAt = Math.min(nextAt, now + this.pollIntervalMs(true))
      }
    }
    for (const id of stops) {
      let due = this.stopSchedule.get(id)?.nextAt
      if (due === undefined) due = this.setResourceSchedule(this.stopSchedule, id, true, true)
      nextAt = Math.min(nextAt, due)
    }
    if (this.pollTimer && this.pollTimerAt <= nextAt) return
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimerAt = nextAt
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.pollOnce({ background: true }).catch(() => {})
    }, Math.max(50, nextAt - now))
  }

  private pollIntervalMs(running: boolean): number {
    const seconds = this.db.getSettings().pollIntervalSec
    return Math.max(running ? 15_000 : 30_000, Number.isFinite(seconds) ? seconds * 1000 : 15_000)
  }

  private setResourceSchedule(
    schedule: Map<string, { nextAt: number; failures: number }>,
    id: string,
    running: boolean,
    succeeded: boolean,
  ): number {
    const failures = succeeded ? 0 : Math.min((schedule.get(id)?.failures ?? 0) + 1, 5)
    const base = this.pollIntervalMs(running)
    const backoffLimit = Math.max(300_000, base)
    const delay = Math.round(base * (2 ** failures) * (1 + Math.random() / 10))
    const nextAt = Date.now() + (succeeded ? delay : Math.min(backoffLimit, delay))
    schedule.set(id, { nextAt, failures })
    return nextAt
  }

  stop(): void {
    this.disposed = true
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  listJobs(filter?: { readonly sessionId?: string; readonly status?: JobStatus }): JobRecord[] {
    return this.db.listJobs(filter)
  }

  getJob(jobId: string): JobRecord | null {
    return this.db.getJob(jobId)
  }

  listPendingStops(): PendingJobStop[] {
    return this.db.listPendingJobStops()
  }

  private notDispatched(jobId: string, node: JobNodeState): boolean {
    return node.status === 'pending' || (node.status === 'submitting' && !this.dispatchingRemoteJobs.has(jobId))
  }

  private enqueueStopsForJob(job: JobRecord): void {
    const grouped = new Map<string, {
      scheduler: SchedulerKind
      schedulerJobIds: Set<string>
      attemptIds: Set<string>
      unconfirmedAttemptIds: Set<string>
    }>()

    const ensureBucket = (resourceId: string, scheduler: SchedulerKind) => {
      let b = grouped.get(resourceId)
      if (!b) {
        b = { scheduler, schedulerJobIds: new Set(), attemptIds: new Set(), unconfirmedAttemptIds: new Set() }
        grouped.set(resourceId, b)
      }
      return b
    }

    for (const node of job.nodes) {
      if (!mayStillRun(node.status) || this.notDispatched(job.id, node)) continue
      const b = ensureBucket(node.resourceId, node.scheduler)
      if (node.schedulerJobId) b.schedulerJobIds.add(node.schedulerJobId)
      if (node.attemptId) b.attemptIds.add(node.attemptId)
      if (!node.schedulerJobId && (node.status === 'submitting' || node.status === 'unknown')) {
        b.unconfirmedAttemptIds.add(node.attemptId)
      }
      if (job.attemptId) b.attemptIds.add(job.attemptId)
    }
    if (!job.nodes.length && job.schedulerJobId) {
      const b = ensureBucket(job.resourceId, job.scheduler)
      b.schedulerJobIds.add(job.schedulerJobId)
      if (job.attemptId) b.attemptIds.add(job.attemptId)
    }
    const now = new Date().toISOString()
    for (const [resourceId, bucket] of grouped) {
      const existing = this.db.listPendingJobStops(resourceId).find((stop) => stop.jobId === job.id)
      const stop: PendingJobStop = {
        ...existing,
        id: existing?.id ?? `stop-${randomUUID().slice(0, 8)}`,
        jobId: job.id,
        title: job.title,
        resourceId,
        scheduler: bucket.scheduler,
        schedulerJobIds: [...bucket.schedulerJobIds],
        attemptIds: [...bucket.attemptIds],
        unconfirmedAttemptIds: [...bucket.unconfirmedAttemptIds],
        createdAt: existing?.createdAt ?? now,
      }
      this.db.upsertPendingJobStop(stop)
    }
  }

  deleteJob(jobId: string): {
    readonly deleted: boolean
    readonly jobId: string
    readonly wasActive: boolean
    readonly backgroundStopQueued: boolean
    readonly pendingStops: readonly PendingJobStop[]
  } {
    const job = this.db.getJob(jobId)
    if (!job) {
      return {
        deleted: false,
        jobId,
        wasActive: false,
        backgroundStopQueued: false,
        pendingStops: this.db.listPendingJobStops(),
      }
    }
    const wasActive = isJobInProgress(job)
    this.db.transaction(() => {
      if (wasActive && !job.cancelRequestedAt) this.enqueueStopsForJob(job)
      this.db.deleteJob(jobId)
    })
    this.emit({ type: 'job.deleted', jobId })

    const pendingStops = this.db.listPendingJobStops()
    const backgroundStopQueued = pendingStops.some((stop) => stop.jobId === jobId)
    if (backgroundStopQueued) {
      this.emit({ type: 'job.stops.updated', pendingStops })
      void this.processPendingStops()
      this.startMonitor()
    }
    return {
      deleted: true,
      jobId,
      wasActive,
      backgroundStopQueued,
      pendingStops: this.db.listPendingJobStops(),
    }
  }

  async processPendingStops(targetResourceId?: string, background = false): Promise<void> {
    if (this.stoppingInFlight || this.disposed) return
    this.stoppingInFlight = true
    let changed = false
    try {
      const stops = this.db.listPendingJobStops(targetResourceId)
        .sort((a, b) => (a.lastAttemptAt ?? '').localeCompare(b.lastAttemptAt ?? ''))
      const usedResources = new Set<string>()
      for (const stop of stops) {
        // A receipt may still provide a scheduler ID that the stop must include.
        if (this.dispatchingRemoteJobs.has(stop.jobId)) {
          if (background) this.setResourceSchedule(this.stopSchedule, stop.resourceId, true, true)
          continue
        }
        if (background && (usedResources.has(stop.resourceId) || (this.stopSchedule.get(stop.resourceId)?.nextAt ?? 0) > Date.now())) continue
        usedResources.add(stop.resourceId)
        const finish = (ok: boolean, detail?: string, seenAttempts: readonly string[] = []) => {
          this.setResourceSchedule(this.stopSchedule, stop.resourceId, true, ok)
          if (ok) {
            this.completeStop(stop)
          } else {
            this.db.upsertPendingJobStop({
              ...stop,
              unconfirmedAttemptIds: stop.unconfirmedAttemptIds?.filter((attempt) => !seenAttempts.includes(attempt)),
              lastAttemptAt: new Date().toISOString(),
              lastError: detail,
            })
          }
          changed = true
        }
        const res = this.db.getResource(stop.resourceId)
        if (!res) {
          finish(false, '计算资源配置缺失，无法确认作业停止')
          continue
        }
        if (res.kind === 'local') {
          for (const pid of stop.schedulerJobIds) {
            killLocalProcessTree(pid)
          }
          const live = stop.schedulerJobIds.some(isProcessAliveLocal)
          finish(!live && !stop.unconfirmedAttemptIds?.length, '本机作业尚未确认停止')
          continue
        }

        const st = await this.ssh.checkAlive(res.id, { autoConnect: false }).catch(() => null)
        if (!st || st.state !== 'connected') {
          finish(false, 'SSH 连接已断开，重连后将继续确认作业停止')
          continue
        }

        const cmd = buildStopJobCommand(stop.scheduler, {
          schedulerJobIds: stop.schedulerJobIds,
          attemptIds: stop.attemptIds,
          unconfirmedAttemptIds: stop.unconfirmedAttemptIds,
        })
        const out = await this.ssh.exec(res.id, cmd, { timeoutMs: 25000, autoConnect: false }).catch((e) => ({
          exitCode: 1,
          stdout: '',
          output: e instanceof Error ? e.message : String(e),
        }))
        const observed = [...out.stdout.matchAll(/^AIMLAB_STOP_OBSERVED ([A-Za-z0-9_.-]+)\r?$/gm)]
          .map((match) => match[1])
        const ok = out.exitCode === 0 && out.stdout.split(/\r?\n/).includes('AIMLAB_STOP_OK')
        finish(ok, (out.output || '未收到确认停止的回执').slice(0, 200), observed)
      }
    } finally {
      this.stoppingInFlight = false
      if (changed) {
        this.emit({ type: 'job.stops.updated', pendingStops: this.db.listPendingJobStops() })
      }
      this.startMonitor()
    }
  }

  private completeStop(stop: PendingJobStop): void {
    let saved: JobRecord | undefined
    this.db.transaction(() => {
      this.db.deletePendingJobStop(stop.id)
      const current = this.db.getJob(stop.jobId)
      if (!current?.cancelRequestedAt || this.db.listPendingJobStops().some((s) => s.jobId === stop.jobId)) return
      saved = this.db.upsertJob({
        ...current,
        status: 'cancelled',
        cancelRequestedAt: undefined,
        errorSummary: undefined,
        needsAttention: false,
        nodes: current.nodes.map((node) => mayStillRun(node.status)
          ? { ...node, status: 'cancelled', errorSummary: undefined } : node),
        updatedAt: new Date().toISOString(),
      })
    })
    if (saved) this.emit({ type: 'job.updated', job: saved })
  }

  private saveAndEmit(next: JobRecord, prev?: JobRecord): JobRecord {
    if (next.cancelRequestedAt && prev) {
      this.db.transaction(() => {
        this.enqueueStopsForJob(next)
        this.db.upsertJob(next)
      })
      this.emit({ type: 'job.stops.updated', pendingStops: this.db.listPendingJobStops() })
    } else this.db.upsertJob(next)
    this.emit({ type: 'job.updated', job: next })
    if (
      prev &&
      prev.status !== next.status &&
      (next.status === 'completed' || isException(next.status))
    ) {
      this.emit({ type: 'job.alert', jobId: next.id, status: next.status, title: next.title })
    }
    if (next.nodes.some(observesNode) || next.cancelRequestedAt) {
      this.startMonitor()
    }
    return next
  }

  async submitJob(input: SubmitJobInput): Promise<JobRecord> {
    const overrides = normalizeSlurmOptions(input)
    const now = new Date().toISOString()
    const jobId = `job-${randomUUID().slice(0, 8)}`
    const attemptId = `att-${randomUUID().slice(0, 12)}`

    if (input.kind === 'workflow') {
      if (!input.workflowId) throw new Error('workflowId is required when kind=workflow')
      const wf = this.db.getWorkflow(input.workflowId)
      if (!wf) throw new Error(`Workflow not found: ${input.workflowId}`)
      return this.submitWorkflowJob(jobId, attemptId, input.sessionId, wf, now, overrides)
    }

    const resourceId = input.resourceId || this.db.getSettings().defaultResourceId || 'local'
    const resource = this.db.getResource(resourceId)
    if (!resource) throw new Error(`Resource not found: ${resourceId}`)
    checkSlurmTargets(overrides, [resource])
    const command = input.command?.trim()
    if (!command) throw new Error('command is required for single/custom job submission')

    const workDir = input.workDir?.trim() ? resolve(input.workDir) : undefined
    const localDir = workDir && resource.kind === 'local' && process.platform !== 'win32'
      ? workDir : join(this.db.dataDir, 'runs', jobId)
    if (workDir) mkdirSync(workDir, { recursive: true })
    mkdirSync(localDir, { recursive: true })
    const remoteDir = resource.kind === 'ssh' && resource.ssh
      ? `${resource.ssh.remoteWorkspaceRoot.replace(/\/+$/, '')}/aimatterlab-runs/${jobId}`
      : undefined

    const node: JobNodeState = {
      nodeId: 'main',
      executionCwd: resource.kind === 'local' ? workDir : undefined,
      uploadDir: resource.kind === 'ssh' ? workDir : undefined,
      label: input.title || '任务',
      toolId: input.kind === 'custom' ? 'custom' : 'single',
      resourceId: resource.id,
      scheduler: resource.scheduler,
      attemptId,
      command,
      localDir,
      remoteDir,
      status: 'submitting',
      paramsSnapshot: [],
      concreteFiles: [],
      outputs: [],
    }

    // Persist intent BEFORE side effects so unknown submissions are never silently duplicated.
    const initial = this.saveAndEmit({
      ...overrides,
      id: jobId,
      attemptId,
      sessionId: input.sessionId,
      kind: input.kind,
      title: input.title || command.slice(0, 60),
      resourceId: resource.id,
      scheduler: resource.scheduler,
      localDir,
      remoteDir,
      status: 'submitting',
      needsAttention: false,
      errorHandled: false,
      lastViewedAt: null,
      lastObservedAt: now,
      nodes: [node],
      submittedAt: now,
      updatedAt: now,
    })

    return this.dispatchSingleNode(initial, node, resource, command)
  }

  private writeNodeExecutionScript(
    node: JobNodeState,
    resource: ResourceRecord,
    command: string,
    overrides: SlurmOptions,
    opts?: {
      readonly preCommands?: readonly string[]
      readonly biasValidation?: WorkflowNode['biasValidation']
    },
  ): string {
    if (node.uploadDir) {
      for (const name of readdirSync(node.uploadDir)) {
        if (/^(?:\.aimlab-|stdout\.log$|stderr\.log$)/i.test(name)) inputPath(node.uploadDir, name)
      }
    }
    const binding = resource.toolEnvs[node.toolId]
    const script = { ...opts, attemptId: node.attemptId, command, envActivate: binding?.envActivate, variables: binding?.variables }
    if (resource.kind === 'local' && process.platform === 'win32') {
      const { main, check } = buildPowerShellScript(script)
      if (check) writeFileSync(join(node.localDir, '.aimlab-check.ps1'), check)
      writeFileSync(join(node.localDir, '.aimlab-run.ps1'), main)
      return '.aimlab-run.ps1'
    }
    const wrapper = buildRunWrapperScript(script)
    if (resource.kind === 'local' || resource.scheduler === 'direct') {
      writeFileSync(join(node.localDir, '.aimlab-run.sh'), wrapper, 'utf8')
      return '.aimlab-run.sh'
    }

    const defaults = resolveSchedulerDefaults(resource, overrides)
    const options = { attemptId: node.attemptId, workDir: node.remoteDir!, defaults }
    const standard = `job.${resource.scheduler}`
    const inputUsesName = node.uploadDir ? existsSync(join(node.uploadDir, standard))
      : node.concreteFiles.some((file) => resolve(node.localDir, file.relativePath).toLowerCase() === join(node.localDir, standard).toLowerCase())
    const scriptName = inputUsesName ? `.aimlab-${node.attemptId}.${resource.scheduler}` : standard
    const header = resource.scheduler === 'slurm'
      ? buildSlurmHeader({ ...options, jobName: `aml-${node.nodeId.replace(/[^a-zA-Z0-9_.-]/g, '_')}` })
      : buildLsfHeader(options)
    writeFileSync(join(node.localDir, scriptName), header + wrapper.replace(/^#!.*\n/, ''), 'utf8')
    return scriptName
  }

  private async dispatchSingleNode(
    job: JobRecord,
    node: JobNodeState,
    resource: ResourceRecord,
    command: string,
    biasValidation?: WorkflowNode['biasValidation'],
    edges?: WorkflowRecord['edges'],
  ): Promise<JobRecord> {
    let preCommands: string[] | undefined
    if (edges) {
      try {
        preCommands = await this.stageIncomingArtifacts(job, edges, node, resource)
      } catch (err) {
        return this.recordSubmissionError(job, [node.nodeId], false, err)
      }
    }
    const original = this.db.getJob(job.id)
    if (!original || original.cancelRequestedAt || original.status === 'cancelled') return original ?? job
    let dispatched = false
    try {
      if (node.scheduler === 'slurm') checkSlurmTargets(job, [resource])
      const scriptName = this.writeNodeExecutionScript(node, resource, command, job, {
        preCommands,
        biasValidation,
      })
      if (resource.kind === 'local') {
        const pid = this.spawnDetachedLocal(node.localDir, node.attemptId, node.executionCwd)
        dispatched = true
        return this.recordSubmissionReceipt(job, new Map([[node.nodeId, String(pid)]]), 'running')
      }

      const remoteDir = node.remoteDir!
      await this.ssh.transfer(resource.id, { direction: 'upload', localPath: node.localDir, uploadDir: node.uploadDir, remotePath: remoteDir })
      const latest = this.db.getJob(job.id)
      if (!latest || latest.cancelRequestedAt || latest.status === 'cancelled') return latest ?? job
      const submitCmd = buildBatchedDagSubmitCommand(resource.scheduler, [
        { nodeId: node.nodeId, workDir: remoteDir, scriptName, parentNodeIds: [] },
      ])
      this.dispatchingRemoteJobs.add(job.id)
      dispatched = true
      const res = await this.ssh.exec(resource.id, submitCmd, { timeoutMs: 45000 })
      if (res.exitCode !== 0) throw new Error(res.output || `Submit exited ${res.exitCode}`)
      const receipts = this.parseSubmissionReceipt(res.stdout, [node.nodeId])
      return this.recordSubmissionReceipt(job, receipts, resource.scheduler === 'direct' ? 'running' : 'queued', [node.nodeId])
    } catch (err) {
      return this.recordSubmissionError(job, [node.nodeId], dispatched, err)
    } finally {
      this.finishRemoteDispatch(job.id)
    }
  }

  private finishRemoteDispatch(jobId: string): void {
    if (this.dispatchingRemoteJobs.delete(jobId) && !this.disposed && this.db.listPendingJobStops().some((stop) => stop.jobId === jobId)) {
      void this.processPendingStops().catch(() => {})
    }
  }

  private parseSubmissionReceipt(stdout: string, nodeIds: readonly string[]): Map<string, string> {
    // The native relay merges stderr. A site banner may precede the final JSON line.
    const lines = stdout.trim().split(/\r?\n/)
    const last = lines.pop()!
    if (lines.some((line) => line.trimStart().startsWith('{'))) throw new Error('提交命令返回多份回执')
    const parsed = JSON.parse(last) as Record<string, unknown> | null
    const receipts = new Map<string, string>()
    for (const nodeId of nodeIds) {
      const id = parsed && Object.hasOwn(parsed, nodeId) ? parsed[nodeId] : undefined
      if (typeof id === 'string' && /^[1-9]\d*$/.test(id)) receipts.set(nodeId, id)
    }
    return receipts
  }

  private recordSubmissionReceipt(
    job: JobRecord,
    receipts: ReadonlyMap<string, string>,
    status: 'queued' | 'running',
    attemptedNodeIds: readonly string[] = [...receipts.keys()],
  ): JobRecord {
    const current = this.db.getJob(job.id)
    if (!current) {
      // Deletion retained the stop intent. Bind late IDs to that same request.
      for (const stop of this.db.listPendingJobStops().filter((s) => s.jobId === job.id)) {
        const confirmed = job.nodes.filter((n) => n.resourceId === stop.resourceId && receipts.has(n.nodeId))
        this.db.upsertPendingJobStop({
          ...stop,
          schedulerJobIds: [...stop.schedulerJobIds, ...confirmed.map((n) => receipts.get(n.nodeId)!)],
          unconfirmedAttemptIds: stop.unconfirmedAttemptIds?.filter((id) => !confirmed.some((n) => n.attemptId === id)),
        })
      }
      return job
    }
    if (!receipts.size && !current.cancelRequestedAt) {
      return this.recordSubmissionError(current, attemptedNodeIds, true, new Error('提交命令未返回有效作业 ID'))
    }

    const now = new Date().toISOString()
    const nextNodes: JobNodeState[] = current.nodes.map((node) => {
      if (!attemptedNodeIds.includes(node.nodeId)) return node
      const id = receipts.get(node.nodeId)
      if (current.cancelRequestedAt) return id ? { ...node, schedulerJobId: id } : node
      if (!id) return { ...node, status: 'unknown', errorSummary: '提交命令未返回有效作业 ID' }
      return {
        ...node,
        status,
        schedulerJobId: id,
        startedAt: status === 'running' && node.scheduler === 'direct' ? now : node.startedAt,
      }
    })
    const first = current.nodes[0]
    const aggregate = current.cancelRequestedAt ? { status: current.status, errorSummary: current.errorSummary } : aggregateWorkflowJobStatus(nextNodes)
    return this.saveAndEmit({
      ...current,
      schedulerJobId: (first && receipts.get(first.nodeId)) ?? current.schedulerJobId,
      status: aggregate.status,
      errorSummary: aggregate.errorSummary,
      needsAttention: current.needsAttention || (isException(aggregate.status) && !current.errorHandled),
      nodes: nextNodes,
      lastObservedAt: now,
      updatedAt: now,
    }, current)
  }

  private recordSubmissionError(job: JobRecord, nodeIds: readonly string[], dispatched: boolean, err: unknown): JobRecord {
    const current = this.db.getJob(job.id)
    if (!current || current.cancelRequestedAt || current.status === 'cancelled') return current ?? job
    const detail = err instanceof Error ? err.message : String(err)
    const errorSummary = dispatched ? `提交回执待核对：${detail}` : `提交前准备或上传失败，未调用调度提交：${detail}`
    const status: JobStatus = dispatched ? 'unknown' : 'failed'
    const nodes = current.nodes.map((node) => nodeIds.includes(node.nodeId) ? { ...node, status, errorSummary } : node)
    const now = new Date().toISOString()
    return this.saveAndEmit({
      ...current,
      status: aggregateWorkflowJobStatus(nodes).status,
      needsAttention: true,
      errorHandled: false,
      errorSummary,
      nodes,
      lastObservedAt: now,
      updatedAt: now,
    }, current)
  }

  private async submitWorkflowJob(
    jobId: string,
    attemptId: string,
    sessionId: string,
    wf: WorkflowRecord,
    now: string,
    overrides: SlurmOptions,
  ): Promise<JobRecord> {
    const ordered = topoSortNodes(wf.nodes, wf.edges)
    if (!ordered.length) throw new Error('流程没有可执行节点。')
    const resources = ordered.map((n) => {
      const res = this.db.getResource(n.resourceId)
      if (!res) throw new Error(`Resource ${n.resourceId} not found for node ${n.label}`)
      return res
    })
    checkSlurmTargets(overrides, resources)
    const runRoot = join(this.db.dataDir, 'runs', jobId)
    mkdirSync(runRoot, { recursive: true })

    const parents = workflowParents(wf)
    const nodeStates: JobNodeState[] = ordered.map((n, index) => {
      const res = resources[index]
      const localDir = safeResolveContained(runRoot, n.id)
      mkdirSync(localDir, { recursive: true })
      const concreteFiles = n.concreteFiles.map((cf) => {
        const dest = inputPath(localDir, cf.relativePath)
        const source = safeResolveContained(nodeFolder(wf.workspaceRoot, wf.id, n.id), cf.relativePath)
        if (source !== cf.absolutePath) throw new Error('工作区输入文件位置已变更 ' + cf.relativePath)
        const bytes = readFileSync(source)
        if (cf.sha256 && createHash('sha256').update(bytes).digest('hex') !== cf.sha256) {
          throw new Error(`节点 ${n.label} 的 ${cf.relativePath} 已在磁盘上修改，请重新加载并核对参数后再提交。`)
        }
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, bytes)
        return { ...cf, absolutePath: dest }
      })
      const remoteDir = res.kind === 'ssh' && res.ssh
        ? `${res.ssh.remoteWorkspaceRoot.replace(/\/+$/, '')}/aimatterlab-runs/${jobId}/${n.id}`
        : undefined
      return {
        nodeId: n.id,
        parentNodeIds: parents.get(n.id),
        biasValidation: n.biasValidation,
        label: n.label,
        toolId: n.toolId,
        resourceId: res.id,
        scheduler: res.scheduler,
        attemptId: `${attemptId}-${index + 1}`,
        command: n.command,
        localDir,
        remoteDir,
        status: 'pending',
        paramsSnapshot: n.params,
        ports: { inputs: n.inputs, outputs: n.outputs },
        concreteFiles,
        outputs: n.outputs.map((o) => o.name),
      }
    })

    const primaryRes = resources[0] ?? this.db.getResource('local')!
    const job = this.saveAndEmit({
      ...overrides,
      id: jobId,
      attemptId,
      sessionId,
      workflowId: wf.id,
      workflowRevision: wf.revision,
      flowEdges: wf.edges,
      kind: 'workflow',
      title: wf.title,
      resourceId: primaryRes.id,
      scheduler: primaryRes.scheduler,
      localDir: runRoot,
      remoteDir: primaryRes.kind === 'ssh' && primaryRes.ssh
        ? `${primaryRes.ssh.remoteWorkspaceRoot.replace(/\/+$/, '')}/aimatterlab-runs/${jobId}`
        : undefined,
      status: 'submitting',
      needsAttention: false,
      errorHandled: false,
      lastViewedAt: null,
      lastObservedAt: now,
      nodes: nodeStates,
      submittedAt: now,
      updatedAt: now,
    })

    // Fast path: all nodes run on the SAME Slurm/LSF/SSH resource -> single tar transfer + batched native dependency chain!
    const sameResource = ordered.every((n) => n.resourceId === primaryRes.id)
    if (sameResource && primaryRes.kind === 'ssh' && (primaryRes.scheduler === 'slurm' || primaryRes.scheduler === 'lsf')) {
      const nodeIds = nodeStates.map((node) => node.nodeId)
      let dispatched = false
      try {
        const submitEntries = ordered.map((n, i) => {
          const st = nodeStates[i]
          const incomingArtifactCmds = wf.edges
            .filter((e) => e.toNodeId === n.id && e.artifactName?.trim())
            .map((e) => {
              const art = e.artifactName!.trim()
              inputPath(st.localDir, art)
              return this.linkRemoteArtifact(e.fromNodeId, art)
            })
          const scriptName = this.writeNodeExecutionScript(st, primaryRes, n.command, job, {
            preCommands: incomingArtifactCmds,
            biasValidation: n.biasValidation,
          })
          return {
            nodeId: n.id,
            workDir: st.remoteDir!,
            scriptName,
            parentNodeIds: st.parentNodeIds ?? [],
          }
        })
        await this.ssh.transfer(primaryRes.id, { direction: 'upload', localPath: runRoot, remotePath: job.remoteDir! })
        const latest = this.db.getJob(job.id)
        if (!latest || latest.cancelRequestedAt || latest.status === 'cancelled') return latest ?? job
        const submitCmd = buildBatchedDagSubmitCommand(primaryRes.scheduler, submitEntries)
        const started = this.saveAndEmit({ ...latest, nodes: latest.nodes.map((node) => ({ ...node, status: 'submitting' })) }, latest)
        const current = this.db.getJob(started.id)
        if (!current || current.cancelRequestedAt || current.status === 'cancelled') return current ?? started
        this.dispatchingRemoteJobs.add(job.id)
        dispatched = true
        const res = await this.ssh.exec(primaryRes.id, submitCmd, { timeoutMs: 60000 })
        if (res.exitCode !== 0) throw new Error(res.output || `DAG submit exited ${res.exitCode}`)
        return this.recordSubmissionReceipt(started, this.parseSubmissionReceipt(res.stdout, nodeIds), 'queued', nodeIds)
      } catch (err) {
        return this.recordSubmissionError(job, nodeIds, dispatched, err)
      } finally {
        this.finishRemoteDispatch(job.id)
      }
    }

    // General path (local or cross-resource DAG): dispatch ready root nodes (those with zero parents)
    return this.advanceReadyWorkflowNodes(job)
  }

  private async stageIncomingArtifacts(
    job: JobRecord,
    edges: WorkflowRecord['edges'],
    targetNode: JobNodeState,
    targetRes: ResourceRecord,
  ): Promise<string[]> {
    const preCommands: string[] = []
    for (const edge of edges) {
      if (edge.toNodeId !== targetNode.nodeId || !edge.artifactName?.trim()) continue
      const art = edge.artifactName.trim()
      const parentState = job.nodes.find((n) => n.nodeId === edge.fromNodeId)
      const parentRes = parentState ? this.db.getResource(parentState.resourceId) : null
      if (!parentState || !parentRes) throw new Error(`找不到上游文件 ${art} 的计算资源`)

      const dst = inputPath(targetNode.localDir, art)
      if (parentRes.kind === 'local') {
        const src = safeResolveContained(parentState.localDir, art)
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
      } else if (parentState.remoteDir) {
        if (parentRes.id === targetRes.id && targetRes.kind === 'ssh') {
          preCommands.push(this.linkRemoteArtifact(parentState.nodeId, art))
        } else {
          // Cross-resource remote -> local staging (dispatchSingleNode uploads localDir if target is SSH)
          mkdirSync(dirname(dst), { recursive: true })
          await this.ssh.transfer(parentRes.id, {
            direction: 'download',
            localPath: dst,
            remotePath: `${parentState.remoteDir}/${art}`,
          })
        }
      } else {
        throw new Error(`找不到上游文件 ${art} 的远程目录`)
      }
    }
    return preCommands
  }

  private linkRemoteArtifact(parentId: string, file: string): string {
    const source = shellQuote(`../${parentId}/${file}`)
    const dest = shellQuote(file)
    return `[ -e ${source} ] && mkdir -p -- "$(dirname -- ${dest})" && ln -sf -- "$PWD"/${source} ${dest} || exit 43`
  }

  private executionPlan(job: JobRecord, node: JobNodeState) {
    // Older records have no edge snapshot. Never use a different session's template.
    const wf = !job.flowEdges && job.workflowId ? this.db.getWorkflow(job.workflowId) : null
    const original = wf?.sessionId === job.sessionId ? wf.nodes.find((n) => n.id === node.nodeId) : undefined
    if (job.kind === 'workflow' && !job.flowEdges && !original) throw new Error('旧记录缺少原始工作流，无法确认上游依赖。')
    const edges = job.flowEdges ?? wf?.edges
    const parents = node.parentNodeIds ?? edges?.filter((e) => e.toNodeId === node.nodeId).map((e) => e.fromNodeId) ?? []
    const ready = parents.every((id) => job.nodes.some((n) => n.nodeId === id && n.status === 'completed'))
    const command = node.command ?? original?.command
    if (!command) throw new Error('旧记录未保留原始命令；请核对原输入后发起新的作业。')
    const resource = this.db.getResource(node.resourceId)
    if (!resource || resource.scheduler !== node.scheduler) throw new Error('原计算资源或调度器不可用。')
    return { ready, edges, args: [
      resource, command, node.biasValidation ?? original?.biasValidation, edges,
    ] as const }
  }

  private async advanceReadyWorkflowNodes(job: JobRecord, resume?: { resourceId?: string }): Promise<JobRecord> {
    if (this.advancingJobs.has(job.id)) return this.db.getJob(job.id) ?? job
    this.advancingJobs.add(job.id)
    let curJob = job
    try {
      for (const candidate of job.nodes) {
        const latest = this.db.getJob(curJob.id)
        if (!latest || latest.cancelRequestedAt || latest.status === 'cancelled') return latest ?? curJob
        curJob = latest
        const node = curJob.nodes.find((n) => n.nodeId === candidate.nodeId)
        if (!node || node.status !== 'pending') continue
        let plan
        try {
          plan = this.executionPlan(curJob, node)
        } catch (err) {
          curJob = this.recordSubmissionError(curJob, [node.nodeId], false, err)
          continue
        }
        if (!plan.ready) continue
        const required = new Set([node.resourceId])
        for (const edge of plan.edges ?? []) {
          if (edge.toNodeId !== node.nodeId || !edge.artifactName?.trim()) continue
          const parent = curJob.nodes.find((n) => n.nodeId === edge.fromNodeId)
          if (parent) required.add(parent.resourceId)
        }
        if (resume?.resourceId && !required.has(resume.resourceId)) continue
        if (resume && [...required].some((id) => id !== 'local' && this.ssh.getStatus(id).state !== 'connected')) continue
        // Commit intent before any process can start, including local children.
        const submitting = { ...node, status: 'submitting' as const }
        const nodes = curJob.nodes.map((n) => n === node ? submitting : n)
        curJob = this.saveAndEmit({ ...curJob, nodes, ...aggregateWorkflowJobStatus(nodes) }, curJob)
        curJob = await this.dispatchSingleNode(curJob, submitting, ...plan.args)
      }
      return this.db.getJob(curJob.id) ?? curJob
    } finally {
      this.advancingJobs.delete(job.id)
    }
  }

  private spawnDetachedLocal(workDir: string, attemptId: string, executionCwd?: string): number {
    const isWin = process.platform === 'win32'
    const outFd = openSync(join(workDir, 'stdout.log'), 'a')
    let errFd: number | undefined
    try {
      errFd = openSync(join(workDir, 'stderr.log'), 'a')
      const args = isWin
        ? [fileURLToPath(new URL('./windows-runner' + extname(import.meta.url), import.meta.url)), attemptId, executionCwd ?? workDir]
        : [join(workDir, '.aimlab-run.sh')]
      const child = spawn(isWin ? process.execPath : 'bash', args, {
        cwd: workDir,
        detached: true,
        ...(isWin && process.versions.electron ? { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } } : {}),
        stdio: ['ignore', outFd, errFd],
        windowsHide: isWin,
      })
      child.on('error', () => {})
      if (!child.pid) throw new Error('本机作业进程未启动')
      child.unref()
      return child.pid
    } finally {
      closeSync(outFd)
      if (errFd !== undefined) closeSync(errFd)
    }
  }

  async pollOnce(options: { readonly background?: boolean; readonly resourceId?: string } = {}): Promise<void> {
    if (this.pollingInFlight || this.disposed) return
    this.pollingInFlight = true
    try {
      await this.processPendingStops(options.resourceId, options.background).catch(() => {})
      // Group active nodes by resourceId for single batched query per SSH resource
      const sshGroups = new Map<string, Array<{ job: JobRecord; node: JobNodeState }>>()
      for (let job of this.db.listJobs()) {
        if (job.cancelRequestedAt || job.status === 'cancelled') continue
        // A restart can fall between committing the last parent and reserving its child.
        // Only snapshot jobs persist 'submitting' before every dispatch, including local ones.
        if (job.status !== 'submitting' && job.flowEdges && job.nodes.some((n) => n.status === 'pending') &&
          !job.nodes.some((n) => n.status === 'submitting')) {
          job = await this.advanceReadyWorkflowNodes(job, options)
        }
        if (!job.nodes.some(observesNode) || job.cancelRequestedAt) continue
        let changed = false
        const nextNodes = [...job.nodes]
        for (let i = 0; i < nextNodes.length; i += 1) {
          const node = nextNodes[i]
          if (!observesNode(node) || (options.resourceId && node.resourceId !== options.resourceId)) continue
          const res = this.db.getResource(node.resourceId)
          if (!res) continue
          if (res.kind === 'local') {
            const exitPath = join(node.localDir, '.aimlab-exit.json')
            let receipt: ReturnType<typeof parseExitUpdate>
            try { receipt = parseExitUpdate(readFileSync(exitPath, 'utf8'), node.attemptId) } catch {}
            if (receipt) {
              nextNodes[i] = { ...node, ...receipt, startedAt: receipt.startedAt ?? node.startedAt }
              changed = true
            } else if (!isProcessAliveLocal(node.schedulerJobId) && node.status === 'running') {
              nextNodes[i] = {
                ...node,
                status: 'unknown',
                errorSummary: 'Local process exited without .aimlab-exit.json receipt',
              }
              changed = true
            }
          } else if (node.remoteDir) {
            const list = sshGroups.get(res.id) ?? []
            list.push({ job, node })
            sshGroups.set(res.id, list)
          }
        }
        if (changed) {
          await this.finalizeNodeUpdates(job, nextNodes)
        }
      }

      for (const [resourceId, entries] of sshGroups) {
        const res = this.db.getResource(resourceId)
        if (!res) continue
        if (options.background && (this.pollSchedule.get(resourceId)?.nextAt ?? 0) > Date.now()) continue
        const cmd = buildBatchedPollCommand(
          res.scheduler,
          entries.map((e) => ({
            nodeId: `${e.job.id}:${e.node.nodeId}`,
            schedulerJobId: e.node.schedulerJobId,
            workDir: e.node.remoteDir!,
          })),
        )
        const out = await this.ssh.exec(resourceId, cmd, { timeoutMs: 25000, autoConnect: false }).catch(() => null)
        const valid = !!out && out.exitCode === 0 && out.stdout.includes('===EXITS===')
        this.setResourceSchedule(
          this.pollSchedule,
          resourceId,
          entries.some((entry) => entry.node.status === 'running'),
          valid && !out?.stdout.includes('===DEGRADED==='),
        )
        if (!valid || !out) continue

        // Map back per job
        const compositeNodes = entries.map((e) => ({ ...e.node, nodeId: `${e.job.id}:${e.node.nodeId}` }))
        const parsed = parseBatchedPollOutput(res.scheduler, out.stdout, compositeNodes)
        const byJob = new Map<string, { job: JobRecord; nodes: JobNodeState[] }>()
        for (const e of entries) {
          const upd = parsed.get(`${e.job.id}:${e.node.nodeId}`)
          if (!upd) continue
          const batch = byJob.get(e.job.id) ?? { job: e.job, nodes: [...e.job.nodes] }
          const index = e.job.nodes.indexOf(e.node)
          batch.nodes[index] = { ...e.node, ...upd }
          byJob.set(e.job.id, batch)
        }
        for (const { job, nodes } of byJob.values()) {
          await this.finalizeNodeUpdates(job, nodes)
        }
      }
    } finally {
      this.pollingInFlight = false
      const [resourceId] = this.reconnects
      if (resourceId) {
        this.reconnects.delete(resourceId)
        await this.onResourceReconnected(resourceId)
      } else this.startMonitor()
    }
  }

  private async finalizeNodeUpdates(snapshot: JobRecord, changes: JobNodeState[]): Promise<void> {
    const prevJob = this.db.getJob(snapshot.id)
    if (!prevJob || prevJob.cancelRequestedAt || prevJob.status === 'cancelled') return
    // During SSH I/O other nodes can finish or retry. Only merge observations of the same attempt.
    const nextNodes = prevJob.nodes.map((node, i) => {
      const before = snapshot.nodes[i]
      return before !== changes[i] && before?.attemptId === node.attemptId && before.status === node.status ? changes[i] : node
    })
    if (nextNodes.every((node, i) => node === prevJob.nodes[i])) return
    const now = new Date().toISOString()
    const agg = aggregateWorkflowJobStatus(nextNodes)
    const newFailure = nextNodes.some((node, i) => isException(node.status) && node.status !== prevJob.nodes[i]?.status)
    const needsReview = newFailure || (agg.status !== prevJob.status && isException(agg.status))
    const completed = agg.status === 'completed' && prevJob.status !== 'completed'
    const nextJob = this.saveAndEmit({
      ...prevJob,
      status: agg.status,
      errorSummary: agg.errorSummary,
      needsAttention: needsReview || completed || (isException(agg.status) && prevJob.needsAttention),
      errorHandled: needsReview ? false : prevJob.errorHandled,
      lastViewedAt: completed ? null : prevJob.lastViewedAt,
      nodes: nextNodes,
      lastObservedAt: now,
      updatedAt: now,
    }, prevJob)
    if (nextJob.workflowId && nextNodes.some((node) => node.status === 'pending')) {
      await this.advanceReadyWorkflowNodes(nextJob, {})
    }
  }

  markViewed(jobId: string): JobRecord {
    const job = this.db.getJob(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    const now = new Date().toISOString()
    const nextNeedsAttention = isException(job.status) && !job.errorHandled
    return this.saveAndEmit({
      ...job,
      lastViewedAt: now,
      needsAttention: nextNeedsAttention,
      updatedAt: now,
    })
  }

  async onResourceReconnected(resourceId: string): Promise<void> {
    if (this.disposed) return
    if (this.pollingInFlight) {
      this.reconnects.add(resourceId)
      return
    }
    this.stopSchedule.delete(resourceId)
    this.pollSchedule.delete(resourceId)
    // Resume only this resource; uncertain submission receipts are reconciled
    // explicitly rather than triggering a burst of per-job scheduler queries.
    await this.pollOnce({ resourceId }).catch(() => {})
  }

  async controlJob(
    jobId: string,
    action: 'cancel' | 'ack_error' | 'retry' | 'reconcile',
    nodeId?: string,
  ): Promise<JobRecord> {
    const job = this.db.getJob(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    const now = new Date().toISOString()

    if (action === 'ack_error') {
      return this.saveAndEmit({
        ...job,
        errorHandled: true,
        needsAttention: false,
        lastViewedAt: job.lastViewedAt ?? now,
        updatedAt: now,
      })
    }

    if ((action === 'cancel' || action === 'reconcile') && job.cancelRequestedAt) {
      await this.processPendingStops()
      return this.db.getJob(job.id) ?? job
    }

    if (action === 'cancel') {
      if (!isJobInProgress(job)) return job
      const nodes = job.nodes.map((node): JobNodeState => {
        if (!mayStillRun(node.status)) return node
        return this.notDispatched(job.id, node)
          ? { ...node, status: 'cancelled' }
          : { ...node, status: 'unknown', errorSummary: ARRIVAL_UNCONFIRMED }
      })
      const awaiting = nodes.some((node) => node.status === 'unknown')
      const requested: JobRecord = {
        ...job,
        status: awaiting ? 'unknown' : 'cancelled',
        cancelRequestedAt: awaiting ? now : undefined,
        errorSummary: awaiting ? ARRIVAL_UNCONFIRMED : undefined,
        needsAttention: awaiting,
        errorHandled: false,
        nodes,
        updatedAt: now,
      }
      this.saveAndEmit(requested, job)
      if (awaiting) await this.processPendingStops()
      return this.db.getJob(job.id) ?? requested
    }

    if (action === 'reconcile') {
      // Never auto-resubmit unknown jobs: inspect scheduler & .aimlab-exit.json first
      let changed = false
      const nextNodes = [...job.nodes]
      for (let i = 0; i < nextNodes.length; i += 1) {
        const node = nextNodes[i]
        if (node.status !== 'unknown' || (nodeId && nodeId !== node.nodeId)) continue
        const res = this.db.getResource(node.resourceId)
        if (!res) continue
        if (res.kind === 'local') {
          const exitPath = join(node.localDir, '.aimlab-exit.json')
          if (existsSync(exitPath)) {
            const match = parseExitUpdate(readFileSync(exitPath, 'utf8'), node.attemptId)
            if (match) {
              nextNodes[i] = {
                ...node,
                ...match,
                startedAt: match.startedAt ?? node.startedAt,
                finishedAt: match.finishedAt ?? node.finishedAt,
              }
              changed = true
            }
          }
          continue
        }
        if (!node.remoteDir) continue
        const exitPath = remotePathQuote(`${node.remoteDir}/.aimlab-exit.json`)
        const cmd = res.scheduler === 'slurm'
          ? `squeue -h -u "$(id -un)" -o "%i|%T|%k" 2>/dev/null | grep -F -- ${shellQuote(node.attemptId)} || true; sacct -n -P -X -u "$(id -un)" -o JobID,State,ExitCode,Comment 2>/dev/null | grep -F -- ${shellQuote(node.attemptId)} || true; cat ${exitPath} 2>/dev/null || true`
          : res.scheduler === 'lsf'
            ? `bjobs -noheader -J ${shellQuote('aimlab_' + node.attemptId)} -o "jobid stat" 2>/dev/null || true; cat ${exitPath} 2>/dev/null || true`
            : `cat ${exitPath} 2>/dev/null || true`
        const out = await this.ssh.exec(res.id, cmd, { timeoutMs: 20000, autoConnect: false }).catch(() => null)
        if (out?.exitCode === 0) {
          const match = parseReconcileOutput(res.scheduler, out.stdout, node.attemptId)
          if (node.schedulerJobId && match.schedulerJobId && node.schedulerJobId !== match.schedulerJobId) continue
          if (match.schedulerJobId || match.status) {
            nextNodes[i] = {
              ...node,
              schedulerJobId: match.schedulerJobId ?? node.schedulerJobId,
              status: match.status ?? node.status,
              exitCode: match.exitCode !== undefined ? match.exitCode : node.exitCode,
              startedAt: match.startedAt ?? node.startedAt,
              finishedAt: match.finishedAt ?? node.finishedAt,
              errorSummary: !match.status || match.status === 'unknown' ? node.errorSummary : undefined,
            }
            changed = true
          }
        }
      }
      if (changed) {
        await this.finalizeNodeUpdates(job, nextNodes)
      }
      return this.db.getJob(jobId) ?? job
    }

    if (action !== 'retry') throw new Error('不支持的作业操作。')
    // An unobserved scheduler result cannot authorize another submission.
    if (job.status === 'cancelled') throw new Error('已取消的作业不能重试。')
    const targetNode = nodeId ? job.nodes.find((n) => n.nodeId === nodeId) : job.nodes.find((n) => n.status === 'failed')
    if (job.cancelRequestedAt || targetNode?.status === 'unknown' || (!targetNode && job.status === 'unknown')) {
      throw new Error('提交或停止回执待核对，不能重试状态未知的节点。')
    }
    if (targetNode?.status !== 'failed') throw new Error('只有明确失败的节点可以重试。')
    if (job.nodes.some((node) => node.status === 'submitting') || this.advancingJobs.has(job.id)) {
      throw new Error('该作业已有节点正在准备或提交。')
    }
    if (hasLiveDependent(job, targetNode)) throw new Error('下游仍依赖原作业号，请先核对下游状态。')
    const plan = this.executionPlan(job, targetNode)
    if (!plan.ready) throw new Error('请先完成此节点的上游作业，再重试该节点。')
    const resetNode: JobNodeState = {
      ...targetNode,
      attemptId: `att-${randomUUID().slice(0, 12)}`,
      status: 'submitting',
      schedulerJobId: undefined,
      errorSummary: undefined,
      exitCode: undefined,
      startedAt: undefined,
      finishedAt: undefined,
    }
    const nodes = job.nodes.map((n) => (n.nodeId === targetNode.nodeId ? resetNode : n))
    const aggregate = aggregateWorkflowJobStatus(nodes)
    const updated = this.saveAndEmit({
      ...job,
      schedulerJobId: targetNode.nodeId === job.nodes[0]?.nodeId ? undefined : job.schedulerJobId,
      ...aggregate,
      needsAttention: isException(aggregate.status),
      errorHandled: false,
      errorSummary: aggregate.errorSummary,
      nodes,
      updatedAt: now,
    })
    return this.dispatchSingleNode(updated, resetNode, ...plan.args)
  }

  private inspectionTarget(jobId: string, nodeId?: string) {
    const job = this.db.getJob(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    const node = (nodeId && job.nodes.find((n) => n.nodeId === nodeId)) || job.nodes[0]
    if (!node) throw new Error('Job has no nodes')
    return { job, node, res: this.db.getResource(node.resourceId) }
  }

  async inspectLogs(jobId: string, nodeId?: string, tailLines = 200): Promise<{
    readonly job: JobRecord
    readonly node: JobNodeState
    readonly stdout: string
    readonly stderr: string
    readonly files: readonly string[]
  }> {
    const { job, node, res } = this.inspectionTarget(jobId, nodeId)

    if (!res || res.kind === 'local' || !node.remoteDir) {
      const readTail = (file: string) => {
        if (!existsSync(file)) return ''
        const lines = readFileSync(file, 'utf8').split(/\r?\n/)
        return lines.slice(-tailLines).join('\n')
      }
      const outputDir = node.executionCwd ?? node.localDir
      const files = existsSync(outputDir)
        ? readdirSync(outputDir).filter((f) => {
            try { return statSync(join(outputDir, f)).isFile() } catch { return false }
          })
        : []
      return {
        job,
        node,
        stdout: readTail(join(node.localDir, 'stdout.log')),
        stderr: readTail(join(node.localDir, 'stderr.log')),
        files,
      }
    }

    const dir = remotePathQuote(node.remoteDir)
    const limit = Math.max(10, Math.min(2000, tailLines))
    const cmd = [
      'echo "===STDOUT==="',
      `tail -n ${limit} ${dir}/stdout.log 2>/dev/null || true`,
      'echo "===STDERR==="',
      `tail -n ${limit} ${dir}/stderr.log 2>/dev/null || true`,
      'echo "===FILES==="',
      `ls -1p ${dir} 2>/dev/null | grep -v '/$' | head -n 80 || true`,
    ].join('\n')
    const out = await this.ssh.exec(res.id, cmd, { timeoutMs: 20000 })
    const parts = out.stdout.split(/===(STDOUT|STDERR|FILES)===\r?\n/)
    const stdout = parts[2]?.trimEnd() ?? ''
    const stderr = parts[4]?.trimEnd() ?? ''
    const files = (parts[6] ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    return { job, node, stdout, stderr, files }
  }

  async sampleCurve(jobId: string, fileName: string, nodeId?: string, maxPoints = 500): Promise<{
    readonly fileName: string
    readonly columns: readonly string[]
    readonly points: ReadonlyArray<readonly number[]>
  }> {
    const { node, res } = this.inspectionTarget(jobId, nodeId)
    const cleanName = fileName.replaceAll('\\', '/').split('/').pop() || fileName

    let rawText = ''
    if (!res || res.kind === 'local' || !node.remoteDir) {
      const abs = safeResolveContained(node.executionCwd ?? node.localDir, cleanName)
      if (!existsSync(abs)) throw new Error(`Output file not found: ${cleanName}`)
      rawText = readFileSync(abs, 'utf8')
    } else {
      const remoteFile = remotePathQuote(`${node.remoteDir}/${cleanName}`)
      const awkCmd = `total=$(wc -l < ${remoteFile} 2>/dev/null || echo 0); step=$(( total / ${maxPoints} + 1 )); awk -v s="$step" 'NR==1 || NR%s==0' ${remoteFile}`
      const out = await this.ssh.exec(res.id, awkCmd, { timeoutMs: 20000 })
      if (out.exitCode !== 0) throw new Error(out.output || `Failed to read ${cleanName}`)
      rawText = out.stdout
    }

    const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    if (lines.length === 0) return { fileName: cleanName, columns: [], points: [] }
    const firstNums = lines[0].split(/[\s,]+/).map(Number)
    const hasHeader = firstNums.some((n) => Number.isNaN(n))
    const dataLines = hasHeader ? lines.slice(1) : lines
    const stride = Math.max(1, Math.floor(dataLines.length / maxPoints))
    const points: number[][] = []
    for (let i = 0; i < dataLines.length; i += stride) {
      const row = dataLines[i].split(/[\s,]+/).map(Number)
      if (row.length > 0 && row.every((n) => Number.isFinite(n))) {
        points.push(row)
      }
    }
    const colCount = points[0]?.length ?? 0
    const columns = hasHeader
      ? lines[0].split(/[\s,]+/).slice(0, colCount)
      : Array.from({ length: colCount }, (_, i) => (i === 0 ? 'step' : `col_${i}`))
    return { fileName: cleanName, columns, points }
  }
}
