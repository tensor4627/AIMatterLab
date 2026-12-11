import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  AimlabEvent,
  JobNodeState,
  JobRecord,
  JobStatus,
  PendingJobStop,
  PluginSettings,
  ResourceRecord,
  SchedulerKind,
  WorkflowRecord,
} from '../shared/types.ts'
import type { StateDatabase } from '../storage/db.ts'
import { isActiveJobStatus } from '../storage/db.ts'
import { remotePathQuote, shellQuote, type SshManager } from '../ssh/transport.ts'
import { topoSortNodes } from '../workflows/concrete-sync.ts'
import {
  buildBatchedDagSubmitCommand,
  buildBatchedPollCommand,
  buildLsfHeader,
  buildRunWrapperScript,
  buildSlurmHeader,
  buildStopJobCommand,
  parseBatchedPollOutput,
  parseExitReceipt,
  parseReconcileOutput,
  resolveSchedulerDefaults,
} from './scripts.ts'

export function isJobInProgress(job: JobRecord): boolean {
  if (isActiveJobStatus(job.status) || job.status === 'unknown') return true
  return job.nodes.some((n) => isActiveJobStatus(n.status) || n.status === 'unknown')
}

function killLocalProcessTree(pidStr?: string): void {
  if (!pidStr || !/^[1-9]\d*$/.test(pidStr) || !Number.isSafeInteger(Number(pidStr))) return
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

export interface SubmitJobInput {
  readonly sessionId: string
  readonly kind: 'single' | 'workflow' | 'custom'
  readonly title?: string
  readonly workflowId?: string
  readonly resourceId?: string
  readonly command?: string
  readonly workDir?: string
}

function aggregateWorkflowJobStatus(nodes: readonly JobNodeState[]): {
  readonly status: JobStatus
  readonly errorSummary?: string
} {
  if (nodes.length === 0) return { status: 'failed', errorSummary: 'No executable nodes' }
  if (nodes.every((n) => n.status === 'completed')) return { status: 'completed' }
  const failed = nodes.find((n) => n.status === 'failed')
  if (failed) return { status: 'failed', errorSummary: `${failed.label}: ${failed.errorSummary || 'failed'}` }
  const unknown = nodes.find((n) => n.status === 'unknown')
  if (unknown) return { status: 'unknown', errorSummary: `${unknown.label}: ${unknown.errorSummary || 'unknown state'}` }
  if (nodes.some((n) => n.status === 'cancelled') && !nodes.some((n) => isActiveJobStatus(n.status))) {
    return { status: 'cancelled' }
  }
  if (nodes.some((n) => n.status === 'running')) return { status: 'running' }
  if (nodes.some((n) => n.status === 'queued')) return { status: 'queued' }
  if (nodes.some((n) => n.status === 'submitting')) return { status: 'submitting' }
  return { status: 'pending' }
}

function isProcessAliveLocal(pidStr?: string): boolean {
  if (!pidStr || !/^[1-9]\d*$/.test(pidStr) || !Number.isSafeInteger(Number(pidStr))) return false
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
  private stoppingInFlight = false
  private disposed = false
  private readonly deletedJobIds = new Set<string>()
  private readonly stagingJobs = new Set<string>()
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
      if (!nodeWasSubmitting && job.status !== 'submitting') continue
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

  private isDeleted(jobId: string): boolean {
    return this.deletedJobIds.has(jobId) || !this.db.getJob(jobId)
  }

  private enqueueStopsForJob(
    job: JobRecord,
    extraIdsByResource?: ReadonlyMap<string, readonly string[]>,
    cancelling = false,
  ): PendingJobStop[] {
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
      if (cancelling && !isActiveJobStatus(node.status) && node.status !== 'unknown') continue
      const b = ensureBucket(node.resourceId, node.scheduler)
      if (node.schedulerJobId) b.schedulerJobIds.add(node.schedulerJobId)
      if (node.attemptId) b.attemptIds.add(node.attemptId)
      if (!node.schedulerJobId && (node.status === 'submitting' || node.status === 'unknown')) {
        b.unconfirmedAttemptIds.add(node.attemptId)
      }
      if (job.attemptId) b.attemptIds.add(job.attemptId)
    }
    if (!cancelling && (grouped.size === 0 || job.schedulerJobId)) {
      const b = ensureBucket(job.resourceId, job.scheduler)
      if (job.schedulerJobId) b.schedulerJobIds.add(job.schedulerJobId)
      if (job.attemptId) b.attemptIds.add(job.attemptId)
    }
    if (extraIdsByResource) {
      for (const [resourceId, ids] of extraIdsByResource) {
        const res = this.db.getResource(resourceId)
        const b = ensureBucket(resourceId, res?.scheduler ?? job.scheduler)
        for (const id of ids) {
          if (id) b.schedulerJobIds.add(id)
        }
        if (job.attemptId) b.attemptIds.add(job.attemptId)
      }
    }

    const created: PendingJobStop[] = []
    const now = new Date().toISOString()
    for (const [resourceId, bucket] of grouped) {
      const existing = cancelling ? this.db.listPendingJobStops(resourceId).find((stop) => stop.jobId === job.id) : undefined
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
      created.push(this.db.upsertPendingJobStop(stop))
    }
    this.emit({ type: 'job.stops.updated', pendingStops: this.db.listPendingJobStops() })
    return created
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
    this.deletedJobIds.add(jobId)
    this.db.deleteJob(jobId)
    this.emit({ type: 'job.deleted', jobId })

    if (wasActive) {
      this.enqueueStopsForJob(job)
      void this.processPendingStops()
      this.startMonitor()
    }
    return {
      deleted: true,
      jobId,
      wasActive,
      backgroundStopQueued: wasActive,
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
            this.db.deletePendingJobStop(stop.id)
            this.completeCancellation(stop.jobId)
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

  private completeCancellation(jobId: string): void {
    const current = this.db.getJob(jobId)
    if (!current?.cancelRequestedAt || this.db.listPendingJobStops().some((stop) => stop.jobId === jobId)) return
    this.saveAndEmit({
      ...current,
      status: 'cancelled',
      cancelRequestedAt: undefined,
      errorSummary: undefined,
      needsAttention: false,
      nodes: current.nodes.map((node) => (isActiveJobStatus(node.status) || node.status === 'unknown')
        ? { ...node, status: 'cancelled', errorSummary: undefined } : node),
      updatedAt: new Date().toISOString(),
    }, current)
  }

  private saveAndEmit(next: JobRecord, prev?: JobRecord): JobRecord {
    const saved = this.db.upsertJob(next)
    this.emit({ type: 'job.updated', job: saved })
    if (
      prev &&
      prev.status !== saved.status &&
      (saved.status === 'completed' || saved.status === 'failed' || saved.status === 'unknown')
    ) {
      this.emit({ type: 'job.alert', jobId: saved.id, status: saved.status, title: saved.title })
    }
    if (saved.nodes.some(observesNode) || saved.cancelRequestedAt) {
      this.startMonitor()
    }
    return saved
  }

  async submitJob(input: SubmitJobInput): Promise<JobRecord> {
    const now = new Date().toISOString()
    const jobId = `job-${randomUUID().slice(0, 8)}`
    const attemptId = `att-${randomUUID().slice(0, 12)}`

    if (input.kind === 'workflow') {
      if (!input.workflowId) throw new Error('workflowId is required when kind=workflow')
      const wf = this.db.getWorkflow(input.workflowId)
      if (!wf) throw new Error(`Workflow not found: ${input.workflowId}`)
      return this.submitWorkflowJob(jobId, attemptId, input.sessionId, wf, now)
    }

    const resourceId = input.resourceId || this.db.getSettings().defaultResourceId || 'local'
    const resource = this.db.getResource(resourceId)
    if (!resource) throw new Error(`Resource not found: ${resourceId}`)
    const command = input.command?.trim()
    if (!command) throw new Error('command is required for single/custom job submission')

    const localDir = input.workDir?.trim() || join(this.db.dataDir, 'runs', jobId)
    mkdirSync(localDir, { recursive: true })
    const remoteDir = resource.kind === 'ssh' && resource.ssh
      ? `${resource.ssh.remoteWorkspaceRoot.replace(/\/+$/, '')}/aimatterlab-runs/${jobId}`
      : undefined

    const node: JobNodeState = {
      nodeId: 'main',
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
    settings: PluginSettings,
    opts?: {
      readonly envActivate?: string
      readonly preCommands?: readonly string[]
      readonly biasValidation?: { readonly required: boolean; readonly explicitAoti?: boolean }
    },
  ): string {
    const wrapper = buildRunWrapperScript({
      attemptId: node.attemptId,
      command,
      envActivate: opts?.envActivate,
      preCommands: opts?.preCommands,
      biasValidation: opts?.biasValidation,
    })
    writeFileSync(join(node.localDir, 'run.sh'), wrapper, 'utf8')
    if (resource.kind === 'local') return 'run.sh'

    const defaults = resolveSchedulerDefaults(resource, settings)
    const workDir = node.remoteDir!
    const scriptName = resource.scheduler === 'slurm' ? 'job.slurm' : resource.scheduler === 'lsf' ? 'job.lsf' : 'run.sh'
    if (resource.scheduler === 'slurm') {
      const header = buildSlurmHeader({ jobName: `aml-${node.nodeId}`, attemptId: node.attemptId, workDir, defaults })
      writeFileSync(join(node.localDir, scriptName), header + wrapper.replace(/^#!.*\n/, ''), 'utf8')
    } else if (resource.scheduler === 'lsf') {
      const header = buildLsfHeader({ attemptId: node.attemptId, workDir, defaults })
      writeFileSync(join(node.localDir, scriptName), header + wrapper.replace(/^#!.*\n/, ''), 'utf8')
    }
    return scriptName
  }

  private async dispatchSingleNode(
    job: JobRecord,
    node: JobNodeState,
    resource: ResourceRecord,
    command: string,
    envActivate?: string,
    biasValidation?: { readonly required: boolean; readonly explicitAoti?: boolean },
    preCommands?: readonly string[],
  ): Promise<JobRecord> {
    const original = this.db.getJob(job.id)
    if (!original || original.cancelRequestedAt || original.status === 'cancelled') return original ?? job
    let dispatched = false
    try {
      const scriptName = this.writeNodeExecutionScript(node, resource, command, this.db.getSettings(), {
        envActivate,
        preCommands,
        biasValidation,
      })
      if (resource.kind === 'local') {
        const pid = this.spawnDetachedLocal(node.localDir, command, node.attemptId)
        return this.recordSubmissionReceipt(job, new Map([[node.nodeId, String(pid)]]), 'running')
      }

      const remoteDir = node.remoteDir!
      this.stagingJobs.add(job.id)
      await this.ssh.transfer(resource.id, { direction: 'upload', localPath: node.localDir, remotePath: remoteDir })
      this.stagingJobs.delete(job.id)
      const latest = this.db.getJob(job.id)
      if (!latest || latest.cancelRequestedAt || latest.status === 'cancelled') return latest ?? job
      const submitCmd = buildBatchedDagSubmitCommand(resource.scheduler, [
        { nodeId: node.nodeId, workDir: remoteDir, scriptName, parentNodeIds: [] },
      ])
      if (latest.nodes.find((current) => current.nodeId === node.nodeId)?.status === 'pending') {
        this.saveAndEmit({
          ...latest,
          nodes: latest.nodes.map((current) => current.nodeId === node.nodeId ? { ...current, status: 'submitting' } : current),
        }, latest)
      }
      const beforeSubmit = this.db.getJob(job.id)
      if (!beforeSubmit || beforeSubmit.cancelRequestedAt || beforeSubmit.status === 'cancelled') return beforeSubmit ?? job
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
    this.stagingJobs.delete(jobId)
    if (this.dispatchingRemoteJobs.delete(jobId) && !this.disposed && this.db.listPendingJobStops().some((stop) => stop.jobId === jobId)) {
      void this.processPendingStops().catch(() => {})
    }
  }

  private parseSubmissionReceipt(stdout: string, nodeIds: readonly string[]): Map<string, string> {
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown> | null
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
      const byResource = new Map<string, string[]>()
      for (const node of job.nodes) {
        const receipt = receipts.get(node.nodeId)
        if (receipt) byResource.set(node.resourceId, [...(byResource.get(node.resourceId) ?? []), receipt])
      }
      if (byResource.size) this.enqueueStopsForJob(job, byResource)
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
    const saved = this.saveAndEmit({
      ...current,
      schedulerJobId: (first && receipts.get(first.nodeId)) ?? current.schedulerJobId,
      status: aggregate.status,
      errorSummary: aggregate.errorSummary,
      needsAttention: current.needsAttention || aggregate.status === 'unknown',
      nodes: nextNodes,
      lastObservedAt: now,
      updatedAt: now,
    }, current)
    if (saved.cancelRequestedAt) {
      if (!this.enqueueStopsForJob(saved, undefined, true).length) this.completeCancellation(saved.id)
      return this.db.getJob(saved.id) ?? saved
    }
    return saved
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
  ): Promise<JobRecord> {
    const ordered = topoSortNodes(wf.nodes, wf.edges)
    const runRoot = join(this.db.dataDir, 'runs', jobId)
    mkdirSync(runRoot, { recursive: true })

    const nodeStates: JobNodeState[] = ordered.map((n) => {
      const res = this.db.getResource(n.resourceId)
      if (!res) throw new Error(`Resource ${n.resourceId} not found for node ${n.label}`)
      const localDir = join(runRoot, n.id)
      mkdirSync(localDir, { recursive: true })
      for (const cf of n.concreteFiles) {
        if (existsSync(cf.absolutePath)) {
          const dest = join(localDir, cf.relativePath)
          mkdirSync(join(dest, '..'), { recursive: true })
          copyFileSync(cf.absolutePath, dest)
        }
      }
      const remoteDir = res.kind === 'ssh' && res.ssh
        ? `${res.ssh.remoteWorkspaceRoot.replace(/\/+$/, '')}/aimatterlab-runs/${jobId}/${n.id}`
        : undefined
      return {
        nodeId: n.id,
        label: n.label,
        toolId: n.toolId,
        resourceId: res.id,
        scheduler: res.scheduler,
        attemptId: `${attemptId}-${n.id}`,
        command: n.command,
        localDir,
        remoteDir,
        status: 'pending',
        paramsSnapshot: n.params,
        concreteFiles: n.concreteFiles,
        outputs: n.outputs.map((o) => o.name),
      }
    })

    const primaryResId = ordered[0]?.resourceId || 'local'
    const primaryRes = this.db.getResource(primaryResId)!
    let job = this.saveAndEmit({
      id: jobId,
      attemptId,
      sessionId,
      workflowId: wf.id,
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
      const parentMap = new Map<string, string[]>()
      for (const e of wf.edges) {
        const list = parentMap.get(e.toNodeId) ?? []
        list.push(e.fromNodeId)
        parentMap.set(e.toNodeId, list)
      }

      const settings = this.db.getSettings()
      const nodeIds = nodeStates.map((node) => node.nodeId)
      let dispatched = false
      try {
        const submitEntries = ordered.map((n, i) => {
          const st = nodeStates[i]
          const envBinding = primaryRes.toolEnvs[n.toolId]
          const incomingArtifactCmds = wf.edges
            .filter((e) => e.toNodeId === n.id && e.artifactName?.trim())
            .map((e) => {
              const art = e.artifactName!.trim()
              return this.linkRemoteArtifact(e.fromNodeId, art)
            })
          const scriptName = this.writeNodeExecutionScript(st, primaryRes, n.command, settings, {
            envActivate: envBinding?.envActivate,
            preCommands: incomingArtifactCmds,
            biasValidation: n.biasValidation,
          })
          return {
            nodeId: n.id,
            workDir: st.remoteDir!,
            scriptName,
            parentNodeIds: parentMap.get(n.id) ?? [],
          }
        })
        this.stagingJobs.add(job.id)
        await this.ssh.transfer(primaryRes.id, { direction: 'upload', localPath: runRoot, remotePath: job.remoteDir! })
        this.stagingJobs.delete(job.id)
        const latest = this.db.getJob(job.id)
        if (!latest || latest.cancelRequestedAt || latest.status === 'cancelled') return latest ?? job
        const submitCmd = buildBatchedDagSubmitCommand(primaryRes.scheduler, submitEntries)
        this.dispatchingRemoteJobs.add(job.id)
        const started = this.saveAndEmit({ ...latest, nodes: latest.nodes.map((node) => ({ ...node, status: 'submitting' })) }, latest)
        if (this.db.getJob(started.id)?.cancelRequestedAt || this.isDeleted(started.id)) return this.db.getJob(started.id) ?? started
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
    job = await this.advanceReadyWorkflowNodes(job, wf)
    return job
  }

  private async stageIncomingArtifacts(
    job: JobRecord,
    wf: WorkflowRecord,
    targetNode: JobNodeState,
    targetRes: ResourceRecord,
  ): Promise<string[]> {
    const preCommands: string[] = []
    for (const edge of wf.edges) {
      if (edge.toNodeId !== targetNode.nodeId || !edge.artifactName?.trim()) continue
      const art = edge.artifactName.trim()
      const parentState = job.nodes.find((n) => n.nodeId === edge.fromNodeId)
      const parentRes = parentState ? this.db.getResource(parentState.resourceId) : null
      if (!parentState || !parentRes) throw new Error(`找不到上游文件 ${art} 的计算资源`)

      if (parentRes.kind === 'local') {
        const src = join(parentState.localDir, art)
        const dst = join(targetNode.localDir, art)
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
      } else if (parentState.remoteDir) {
        if (parentRes.id === targetRes.id && targetRes.kind === 'ssh') {
          preCommands.push(this.linkRemoteArtifact(parentState.nodeId, art))
        } else {
          // Cross-resource remote -> local staging (dispatchSingleNode uploads localDir if target is SSH)
          const dst = join(targetNode.localDir, art)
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

  private async advanceReadyWorkflowNodes(job: JobRecord, wf: WorkflowRecord): Promise<JobRecord> {
    if (this.advancingJobs.has(job.id)) return this.db.getJob(job.id) ?? job
    this.advancingJobs.add(job.id)
    let curJob = job
    try {
      for (const wfNode of wf.nodes) {
        const latest = this.db.getJob(curJob.id)
        if (!latest || latest.cancelRequestedAt || latest.status === 'cancelled') return latest ?? curJob
        curJob = latest
        const node = curJob.nodes.find((n) => n.nodeId === wfNode.id)
        if (!node || node.status !== 'pending') continue
        const parents = wf.edges.filter((e) => e.toNodeId === wfNode.id).map((e) => e.fromNodeId)
        if (!parents.every((p) => latest.nodes.find((n) => n.nodeId === p)?.status === 'completed')) continue
        const res = this.db.getResource(node.resourceId)
        if (!res) continue
        const envBinding = res.toolEnvs[wfNode.toolId]
        let preCommands: string[]
        this.stagingJobs.add(curJob.id)
        try {
          preCommands = await this.stageIncomingArtifacts(curJob, wf, node, res)
        } catch (err) {
          curJob = this.recordSubmissionError(curJob, [node.nodeId], false, err)
          continue
        } finally {
          this.stagingJobs.delete(curJob.id)
        }
        curJob = await this.dispatchSingleNode(
          curJob,
          node,
          res,
          node.command ?? wfNode.command,
          envBinding?.envActivate,
          wfNode.biasValidation,
          preCommands,
        )
      }
      return this.db.getJob(curJob.id) ?? curJob
    } finally {
      this.advancingJobs.delete(job.id)
    }
  }

  private spawnDetachedLocal(workDir: string, command: string, attemptId: string): number {
    const outFd = openSync(join(workDir, 'stdout.log'), 'a')
    const errFd = openSync(join(workDir, 'stderr.log'), 'a')
    const isWin = process.platform === 'win32'
    const exitFile = join(workDir, '.aimlab-exit.json')
    const startedAt = new Date().toISOString()

    if (isWin) {
      const psScript = [
        '$ErrorActionPreference = "Continue"',
        command,
        '$code = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } elseif ($?) { 0 } else { 1 }',
        `$fin = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")`,
        `$payload = @{ attemptId = "${attemptId}"; exitCode = $code; startedAt = "${startedAt}"; finishedAt = $fin } | ConvertTo-Json -Compress`,
        `[System.IO.File]::WriteAllText('${exitFile.replaceAll("'", "''")}', $payload, [System.Text.UTF8Encoding]::new($false))`,
        'exit $code',
      ].join('\n')
      writeFileSync(join(workDir, 'run.ps1'), psScript, 'utf8')
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(workDir, 'run.ps1')], {
        cwd: workDir,
        detached: true,
        stdio: ['ignore', outFd, errFd],
        windowsHide: true,
      })
      closeSync(outFd)
      closeSync(errFd)
      return this.confirmLocalSpawn(child)
    }

    const child = spawn('bash', [join(workDir, 'run.sh')], {
      cwd: workDir,
      detached: true,
      stdio: ['ignore', outFd, errFd],
    })
    closeSync(outFd)
    closeSync(errFd)
    return this.confirmLocalSpawn(child)
  }

  private confirmLocalSpawn(child: ReturnType<typeof spawn>): number {
    child.on('error', () => {})
    if (!child.pid) throw new Error('本机作业进程未启动')
    child.unref()
    return child.pid
  }

  async pollOnce(options: { readonly background?: boolean; readonly resourceId?: string } = {}): Promise<void> {
    if (this.pollingInFlight || this.disposed) return
    this.pollingInFlight = true
    try {
      await this.processPendingStops(options.resourceId, options.background).catch(() => {})
      const activeJobs = this.db.listJobs().filter((job) => !job.cancelRequestedAt && job.nodes.some(observesNode))
      if (activeJobs.length === 0) return

      // Group active nodes by resourceId for single batched query per SSH resource
      const sshGroups = new Map<string, Array<{ job: JobRecord; node: JobNodeState }>>()
      for (const job of activeJobs) {
        let changed = false
        const nextNodes = [...job.nodes]
        for (let i = 0; i < nextNodes.length; i += 1) {
          const node = nextNodes[i]
          if (!observesNode(node) || (options.resourceId && node.resourceId !== options.resourceId)) continue
          const res = this.db.getResource(node.resourceId)
          if (!res) continue
          if (res.kind === 'local') {
            const exitPath = join(node.localDir, '.aimlab-exit.json')
            let receipt: ReturnType<typeof parseExitReceipt>
            try { receipt = parseExitReceipt(readFileSync(exitPath, 'utf8'), node.attemptId) } catch {}
            if (receipt) {
              nextNodes[i] = {
                ...node,
                status: receipt.exitCode === 0 ? 'completed' : 'failed',
                exitCode: receipt.exitCode,
                startedAt: receipt.startedAt ?? node.startedAt,
                finishedAt: receipt.finishedAt,
                errorSummary: receipt.exitCode === 0 ? undefined : `Exited with code ${receipt.exitCode}`,
              }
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
        const byJob = new Map<string, JobRecord>()
        for (const e of entries) {
          const upd = parsed.get(`${e.job.id}:${e.node.nodeId}`)
          if (!upd) continue
          const cur = byJob.get(e.job.id) ?? this.db.getJob(e.job.id)
          if (!cur || cur.cancelRequestedAt) continue
          const nextNodes = cur.nodes.map((n) =>
            n.nodeId === e.node.nodeId && n.attemptId === e.node.attemptId && observesNode(n)
              ? {
                  ...n,
                  status: upd.status ?? n.status,
                  exitCode: upd.exitCode !== undefined ? upd.exitCode : n.exitCode,
                  startedAt: upd.startedAt ?? n.startedAt,
                  finishedAt: upd.finishedAt ?? n.finishedAt,
                  errorSummary: upd.errorSummary ?? n.errorSummary,
                }
              : n,
          )
          byJob.set(e.job.id, { ...cur, nodes: nextNodes })
        }
        for (const updated of byJob.values()) {
          const orig = this.db.getJob(updated.id)
          if (!orig || this.deletedJobIds.has(orig.id)) continue
          await this.finalizeNodeUpdates(orig, [...updated.nodes])
        }
      }
    } finally {
      this.pollingInFlight = false
      this.startMonitor()
    }
  }

  private async finalizeNodeUpdates(prevJob: JobRecord, nextNodes: JobNodeState[]): Promise<void> {
    if (this.isDeleted(prevJob.id) || this.db.getJob(prevJob.id)?.cancelRequestedAt) return
    const now = new Date().toISOString()
    const agg = aggregateWorkflowJobStatus(nextNodes)
    const becameTerminal = prevJob.status !== agg.status &&
      (agg.status === 'completed' || agg.status === 'failed' || agg.status === 'unknown')
    let nextJob: JobRecord = {
      ...prevJob,
      status: agg.status,
      errorSummary: agg.errorSummary ?? prevJob.errorSummary,
      needsAttention: becameTerminal ? true : prevJob.needsAttention,
      nodes: nextNodes,
      lastObservedAt: now,
      updatedAt: now,
    }
    nextJob = this.saveAndEmit(nextJob, prevJob)

    if (nextJob.workflowId && nextNodes.some((node) => node.status === 'pending')) {
      const wf = this.db.getWorkflow(nextJob.workflowId)
      if (wf) {
        await this.advanceReadyWorkflowNodes(nextJob, wf)
      }
    }
  }

  markViewed(jobId: string): JobRecord {
    const job = this.db.getJob(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    const now = new Date().toISOString()
    const isException = job.status === 'failed' || job.status === 'unknown'
    const nextNeedsAttention = isException ? !job.errorHandled : false
    return this.saveAndEmit({
      ...job,
      lastViewedAt: now,
      needsAttention: nextNeedsAttention,
      updatedAt: now,
    })
  }

  async onResourceReconnected(resourceId: string): Promise<void> {
    if (this.disposed) return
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

    if (action === 'cancel') {
      if (job.cancelRequestedAt) {
        await this.processPendingStops()
        return this.db.getJob(job.id) ?? job
      }
      if (!isJobInProgress(job)) return job
      const nodes = job.nodes.map((node): JobNodeState => {
        if (!isActiveJobStatus(node.status) && node.status !== 'unknown') return node
        const res = this.db.getResource(node.resourceId)
        if (node.status === 'pending' || (node.status === 'submitting' && this.stagingJobs.has(job.id))) {
          return { ...node, status: 'cancelled' }
        }
        if (res?.kind === 'local' && node.schedulerJobId) {
          killLocalProcessTree(node.schedulerJobId)
          if (!isProcessAliveLocal(node.schedulerJobId)) return { ...node, status: 'cancelled' }
        }
        return { ...node, status: 'unknown', errorSummary: ARRIVAL_UNCONFIRMED }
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
      if (awaiting) this.enqueueStopsForJob(requested, undefined, true)
      const saved = this.saveAndEmit(requested, job)
      if (!awaiting) return saved
      await this.processPendingStops()
      return this.db.getJob(job.id) ?? saved
    }

    if (action === 'reconcile') {
      if (job.cancelRequestedAt) {
        await this.processPendingStops()
        return this.db.getJob(job.id) ?? job
      }
      // Never auto-resubmit unknown jobs: inspect scheduler & .aimlab-exit.json first
      let changed = false
      const nextNodes = [...job.nodes]
      for (let i = 0; i < nextNodes.length; i += 1) {
        const node = nextNodes[i]
        if (node.status !== 'unknown') continue
        const res = this.db.getResource(node.resourceId)
        if (!res) continue
        if (res.kind === 'local') {
          const exitPath = join(node.localDir, '.aimlab-exit.json')
          if (existsSync(exitPath)) {
            const match = parseExitReceipt(readFileSync(exitPath, 'utf8'), node.attemptId)
            if (match) {
              nextNodes[i] = {
                ...node,
                status: match.exitCode === 0 ? 'completed' : 'failed',
                exitCode: match.exitCode ?? node.exitCode,
                startedAt: match.startedAt ?? node.startedAt,
                finishedAt: match.finishedAt ?? node.finishedAt,
                errorSummary: match.exitCode === 0 ? undefined : `Exited with code ${match.exitCode}`,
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
          if (match.schedulerJobId || match.status) {
            nextNodes[i] = {
              ...node,
              schedulerJobId: match.schedulerJobId ?? node.schedulerJobId,
              status: match.status ?? node.status,
              exitCode: match.exitCode !== undefined ? match.exitCode : node.exitCode,
              startedAt: match.startedAt ?? node.startedAt,
              finishedAt: match.finishedAt ?? node.finishedAt,
              errorSummary: match.status === 'completed' ? undefined : node.errorSummary,
            }
            changed = true
          }
        }
      }
      if (changed) {
        await this.finalizeNodeUpdates(job, nextNodes)
      }
      await this.pollOnce()
      return this.db.getJob(jobId)!
    }

    // An unobserved scheduler result cannot authorize another submission.
    const targetNode = nodeId ? job.nodes.find((n) => n.nodeId === nodeId) : job.nodes.find((n) => n.status === 'failed')
    if (job.cancelRequestedAt || targetNode?.status === 'unknown' || (!targetNode && job.status === 'unknown')) {
      throw new Error('提交或停止回执待核对，不能重试状态未知的节点。')
    }
    if (targetNode?.status !== 'failed') throw new Error('只有明确失败的节点可以重试。')
    if (job.nodes.some((node) => node.status === 'submitting') || this.advancingJobs.has(job.id)) {
      throw new Error('该作业已有节点正在准备或提交。')
    }
    const res = this.db.getResource(targetNode.resourceId)
    if (!res) throw new Error(`Resource not found: ${targetNode.resourceId}`)
    const wf = job.workflowId ? this.db.getWorkflow(job.workflowId) : null
    const wfNode = wf?.nodes.find((n) => n.id === targetNode.nodeId)
    if (wf?.edges.some((edge) => edge.toNodeId === targetNode.nodeId
      && !job.nodes.some((node) => node.nodeId === edge.fromNodeId && node.status === 'completed'))) {
      throw new Error('请先完成此节点的上游作业，再重试该节点。')
    }
    const command = targetNode.command ?? wfNode?.command
    if (!command) throw new Error('旧记录未保留原始命令；请核对原输入后发起新的作业。')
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
    const updated = this.saveAndEmit({
      ...job,
      schedulerJobId: targetNode.nodeId === job.nodes[0]?.nodeId ? undefined : job.schedulerJobId,
      status: 'submitting',
      needsAttention: false,
      errorHandled: false,
      errorSummary: undefined,
      nodes: job.nodes.map((n) => (n.nodeId === targetNode.nodeId ? resetNode : n)),
      updatedAt: now,
    })
    let preCommands: string[] | undefined
    this.stagingJobs.add(jobId)
    try {
      if (wf && wfNode) preCommands = await this.stageIncomingArtifacts(updated, wf, resetNode, res)
    } catch (err) {
      return this.recordSubmissionError(updated, [resetNode.nodeId], false, err)
    } finally {
      this.stagingJobs.delete(jobId)
    }
    return this.dispatchSingleNode(updated, resetNode, res, command, res.toolEnvs[targetNode.toolId]?.envActivate, wfNode?.biasValidation, preCommands)
  }

  async inspectLogs(jobId: string, nodeId?: string, tailLines = 200): Promise<{
    readonly job: JobRecord
    readonly node: JobNodeState
    readonly stdout: string
    readonly stderr: string
    readonly files: readonly string[]
  }> {
    const job = this.db.getJob(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    const node = (nodeId ? job.nodes.find((n) => n.nodeId === nodeId) : job.nodes[0]) ?? job.nodes[0]
    if (!node) throw new Error('Job has no nodes')
    const res = this.db.getResource(node.resourceId)

    if (!res || res.kind === 'local' || !node.remoteDir) {
      const readTail = (file: string) => {
        if (!existsSync(file)) return ''
        const lines = readFileSync(file, 'utf8').split(/\r?\n/)
        return lines.slice(-tailLines).join('\n')
      }
      const files = existsSync(node.localDir)
        ? readdirSync(node.localDir).filter((f) => {
            try { return statSync(join(node.localDir, f)).isFile() } catch { return false }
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
    const cmd = [
      'echo "===STDOUT==="',
      `tail -n ${Math.max(10, Math.min(2000, tailLines))} ${dir}/stdout.log 2>/dev/null || true`,
      'echo "===STDERR==="',
      `tail -n ${Math.max(10, Math.min(2000, tailLines))} ${dir}/stderr.log 2>/dev/null || true`,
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
    const job = this.db.getJob(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    const node = (nodeId ? job.nodes.find((n) => n.nodeId === nodeId) : job.nodes[0]) ?? job.nodes[0]
    if (!node) throw new Error('Job has no nodes')
    const cleanName = fileName.replaceAll('\\', '/').split('/').pop() || fileName
    const res = this.db.getResource(node.resourceId)

    let rawText = ''
    if (!res || res.kind === 'local' || !node.remoteDir) {
      const abs = join(node.localDir, cleanName)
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
