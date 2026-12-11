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
  parseReconcileOutput,
  resolveSchedulerDefaults,
} from './scripts.ts'

export function isJobInProgress(job: JobRecord): boolean {
  if (isActiveJobStatus(job.status) || job.status === 'unknown') return true
  return job.nodes.some((n) => isActiveJobStatus(n.status) || n.status === 'unknown')
}

function killLocalProcessTree(pidStr?: string): void {
  if (!pidStr || !/^\d+$/.test(pidStr)) return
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
  if (!pidStr || !/^\d+$/.test(pidStr)) return false
  try {
    process.kill(Number(pidStr), 0)
    return true
  } catch {
    return false
  }
}

export class JobService {
  readonly db: StateDatabase
  private readonly ssh: SshManager
  private readonly emit: (ev: AimlabEvent) => void
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private pollingInFlight = false
  private stoppingInFlight = false
  private disposed = false
  private readonly deletedJobIds = new Set<string>()

  constructor(db: StateDatabase, ssh: SshManager, emit: (ev: AimlabEvent) => void) {
    this.db = db
    this.ssh = ssh
    this.emit = emit
  }

  startMonitor(): void {
    if (this.disposed || this.pollTimer) return
    const hasWork = this.db.listJobs().some((j) => isActiveJobStatus(j.status))
      || this.db.listPendingJobStops().length > 0
    if (!hasWork) return
    const intervalMs = Math.max(5000, this.db.getSettings().pollIntervalSec * 1000)
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.pollOnce().finally(() => {
        if (!this.disposed) this.startMonitor()
      })
    }, intervalMs)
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
  ): PendingJobStop[] {
    const grouped = new Map<string, {
      scheduler: SchedulerKind
      schedulerJobIds: Set<string>
      attemptIds: Set<string>
    }>()

    const ensureBucket = (resourceId: string, scheduler: SchedulerKind) => {
      let b = grouped.get(resourceId)
      if (!b) {
        b = { scheduler, schedulerJobIds: new Set(), attemptIds: new Set() }
        grouped.set(resourceId, b)
      }
      return b
    }

    for (const node of job.nodes) {
      const res = this.db.getResource(node.resourceId)
      const b = ensureBucket(node.resourceId, res?.scheduler ?? node.scheduler)
      if (node.schedulerJobId) b.schedulerJobIds.add(node.schedulerJobId)
      if (node.attemptId) b.attemptIds.add(node.attemptId)
      if (job.attemptId) b.attemptIds.add(job.attemptId)
    }
    if (grouped.size === 0 || job.schedulerJobId) {
      const res = this.db.getResource(job.resourceId)
      const b = ensureBucket(job.resourceId, res?.scheduler ?? job.scheduler)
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
      const stop: PendingJobStop = {
        id: `stop-${randomUUID().slice(0, 8)}`,
        jobId: job.id,
        title: job.title,
        resourceId,
        scheduler: bucket.scheduler,
        schedulerJobIds: [...bucket.schedulerJobIds],
        attemptIds: [...bucket.attemptIds],
        createdAt: now,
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

  async processPendingStops(targetResourceId?: string): Promise<void> {
    if (this.stoppingInFlight || this.disposed) return
    this.stoppingInFlight = true
    let changed = false
    try {
      const stops = this.db.listPendingJobStops(targetResourceId)
      for (const stop of stops) {
        const res = this.db.getResource(stop.resourceId)
        if (!res) {
          this.db.deletePendingJobStop(stop.id)
          changed = true
          continue
        }
        if (res.kind === 'local') {
          for (const pid of stop.schedulerJobIds) {
            killLocalProcessTree(pid)
          }
          this.db.deletePendingJobStop(stop.id)
          changed = true
          continue
        }

        const st = await this.ssh.checkAlive(res.id).catch(() => null)
        if (!st || st.state !== 'connected') {
          this.db.upsertPendingJobStop({
            ...stop,
            lastAttemptAt: new Date().toISOString(),
            lastError: 'SSH 连接已断开，重连后将自动彻底停止该作业',
          })
          changed = true
          continue
        }

        const cmd = buildStopJobCommand(res.scheduler, {
          schedulerJobIds: stop.schedulerJobIds,
          attemptIds: stop.attemptIds,
        })
        const out = await this.ssh.exec(res.id, cmd, { timeoutMs: 25000 }).catch((e) => ({
          exitCode: 1,
          stdout: '',
          output: e instanceof Error ? e.message : String(e),
        }))
        if (out.exitCode === 0 && out.stdout.includes('AIMLAB_STOP_OK')) {
          this.db.deletePendingJobStop(stop.id)
          changed = true
        } else {
          this.db.upsertPendingJobStop({
            ...stop,
            lastAttemptAt: new Date().toISOString(),
            lastError: (out.output || 'stop command failed').slice(0, 200),
          })
          changed = true
        }
      }
    } finally {
      this.stoppingInFlight = false
      if (changed) {
        this.emit({ type: 'job.stops.updated', pendingStops: this.db.listPendingJobStops() })
      }
    }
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
    if (isActiveJobStatus(saved.status)) {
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
    const now = new Date().toISOString()
    let scriptName: string
    try {
      scriptName = this.writeNodeExecutionScript(node, resource, command, this.db.getSettings(), {
        envActivate,
        preCommands,
        biasValidation,
      })
    } catch (err) {
      return this.recordSubmissionError(job, [node.nodeId], false, err)
    }

    if (resource.kind === 'local') {
      const pid = this.spawnDetachedLocal(node.localDir, command, node.attemptId)
      if (this.isDeleted(job.id)) {
        killLocalProcessTree(String(pid))
        return job
      }
      const nextNode: JobNodeState = { ...node, schedulerJobId: String(pid), status: 'running', startedAt: now }
      return this.saveAndEmit({
        ...job,
        schedulerJobId: String(pid),
        status: 'running',
        nodes: job.nodes.map((n) => (n.nodeId === node.nodeId ? nextNode : n)),
        lastObservedAt: now,
        updatedAt: now,
      }, job)
    }

    const remoteDir = node.remoteDir!

    let dispatched = false
    try {
      await this.ssh.transfer(resource.id, { direction: 'upload', localPath: node.localDir, remotePath: remoteDir })
      if (this.isDeleted(job.id) || this.db.getJob(job.id)?.status === 'cancelled') return this.db.getJob(job.id) ?? job
      const submitCmd = buildBatchedDagSubmitCommand(resource.scheduler, [
        { nodeId: node.nodeId, workDir: remoteDir, scriptName, parentNodeIds: [] },
      ])
      dispatched = true
      const res = await this.ssh.exec(resource.id, submitCmd, { timeoutMs: 45000 })
      if (res.exitCode !== 0) throw new Error(res.output || `Submit exited ${res.exitCode}`)
      const parsed = JSON.parse(res.stdout.trim()) as Record<string, string>
      const jid = parsed[node.nodeId]
      if (!jid) throw new Error(`Missing scheduler job id in response: ${res.stdout}`)
      if (this.isDeleted(job.id)) {
        this.enqueueStopsForJob(job, new Map([[resource.id, [jid]]]))
        void this.processPendingStops()
        return job
      }
      const nextStatus: JobStatus = resource.scheduler === 'direct' ? 'running' : 'queued'
      const nextNode: JobNodeState = { ...node, schedulerJobId: jid, status: nextStatus }
      const nextNodes = job.nodes.map((n) => (n.nodeId === node.nodeId ? nextNode : n))
      const agg = aggregateWorkflowJobStatus(nextNodes)
      return this.saveAndEmit({
        ...job,
        schedulerJobId: jid,
        status: agg.status,
        nodes: nextNodes,
        lastObservedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }, job)
    } catch (err) {
      return this.recordSubmissionError(job, [node.nodeId], dispatched, err)
    }
  }

  private recordSubmissionError(job: JobRecord, nodeIds: readonly string[], dispatched: boolean, err: unknown): JobRecord {
    const current = this.db.getJob(job.id)
    if (this.isDeleted(job.id) || current?.status === 'cancelled') return current ?? job
    const before = current ?? job
    const detail = err instanceof Error ? err.message : String(err)
    const errorSummary = dispatched ? `提交回执待核对：${detail}` : `提交前准备或上传失败，未调用调度提交：${detail}`
    const status: JobStatus = dispatched ? 'unknown' : 'failed'
    const nodes: JobNodeState[] = before.nodes.map((n) => nodeIds.includes(n.nodeId) ? { ...n, status, errorSummary } : n)
    const now = new Date().toISOString()
    return this.saveAndEmit({
      ...before,
      status: aggregateWorkflowJobStatus(nodes).status,
      needsAttention: true,
      errorHandled: false,
      errorSummary,
      nodes,
      lastObservedAt: now,
      updatedAt: now,
    }, before)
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
      let dispatched = false
      try {
        const submitEntries = ordered.map((n, i) => {
          const st = nodeStates[i]
          const envBinding = primaryRes.toolEnvs[n.toolId]
          const incomingArtifactCmds = wf.edges
            .filter((e) => e.toNodeId === n.id && e.artifactName?.trim())
            .map((e) => {
              const art = e.artifactName!.trim()
              const src = `../${e.fromNodeId}/${art}`
              return `if [ -e ${shellQuote(src)} ]; then ln -sf ${shellQuote(src)} ${shellQuote(art)}; fi`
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
        await this.ssh.transfer(primaryRes.id, { direction: 'upload', localPath: runRoot, remotePath: job.remoteDir! })
        if (this.isDeleted(job.id) || this.db.getJob(job.id)?.status === 'cancelled') return this.db.getJob(job.id) ?? job
        const submitCmd = buildBatchedDagSubmitCommand(primaryRes.scheduler, submitEntries)
        dispatched = true
        const res = await this.ssh.exec(primaryRes.id, submitCmd, { timeoutMs: 60000 })
        if (res.exitCode !== 0) throw new Error(res.output || `DAG submit exited ${res.exitCode}`)
        const idMap = JSON.parse(res.stdout.trim()) as Record<string, string>
        if (this.isDeleted(job.id)) {
          this.enqueueStopsForJob(job, new Map([[primaryRes.id, Object.values(idMap).filter(Boolean)]]))
          void this.processPendingStops()
          return job
        }
        const nextNodes = nodeStates.map((ns) => ({
          ...ns,
          schedulerJobId: idMap[ns.nodeId],
          status: (idMap[ns.nodeId] ? 'queued' : 'unknown') as JobStatus,
        }))
        const agg = aggregateWorkflowJobStatus(nextNodes)
        return this.saveAndEmit({
          ...job,
          schedulerJobId: idMap[ordered[0].id],
          status: agg.status,
          needsAttention: agg.status === 'unknown',
          errorSummary: agg.errorSummary,
          nodes: nextNodes,
          lastObservedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }, job)
      } catch (err) {
        return this.recordSubmissionError(job, nodeStates.map((n) => n.nodeId), dispatched, err)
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
      if (!parentState || !parentRes) continue

      if (parentRes.kind === 'local' && targetRes.kind === 'local') {
        const src = join(parentState.localDir, art)
        const dst = join(targetNode.localDir, art)
        if (existsSync(src)) {
          mkdirSync(dirname(dst), { recursive: true })
          copyFileSync(src, dst)
        }
      } else if (parentRes.kind === 'ssh' && parentState.remoteDir) {
        if (parentRes.id === targetRes.id && targetRes.kind === 'ssh') {
          const src = `../${parentState.nodeId}/${art}`
          preCommands.push(`if [ -e ${shellQuote(src)} ]; then ln -sf ${shellQuote(src)} ${shellQuote(art)}; fi`)
        } else {
          // Cross-resource remote -> local staging (dispatchSingleNode uploads localDir if target is SSH)
          const dst = join(targetNode.localDir, art)
          await this.ssh.transfer(parentRes.id, {
            direction: 'download',
            localPath: dst,
            remotePath: `${parentState.remoteDir}/${art}`,
          }).catch(() => {})
        }
      }
      // Note: parent local -> target remote SSH is staged directly into targetNode.localDir (already uploaded by dispatchSingleNode)
      if (parentRes.kind === 'local' && targetRes.kind === 'ssh') {
        const src = join(parentState.localDir, art)
        const dst = join(targetNode.localDir, art)
        if (existsSync(src)) {
          mkdirSync(dirname(dst), { recursive: true })
          copyFileSync(src, dst)
        }
      }
    }
    return preCommands
  }

  private async advanceReadyWorkflowNodes(job: JobRecord, wf: WorkflowRecord): Promise<JobRecord> {
    let curJob = job
    for (const wfNode of wf.nodes) {
      if (this.isDeleted(curJob.id)) return curJob
      const nodeState = curJob.nodes.find((n) => n.nodeId === wfNode.id)
      if (!nodeState || nodeState.status !== 'pending') continue
      const parents = wf.edges.filter((e) => e.toNodeId === wfNode.id).map((e) => e.fromNodeId)
      const allParentsDone = parents.every((pid) => curJob.nodes.find((n) => n.nodeId === pid)?.status === 'completed')
      if (!allParentsDone) continue

      const res = this.db.getResource(nodeState.resourceId)
      if (!res) continue
      const envBinding = res.toolEnvs[wfNode.toolId]
      let preCommands: string[]
      try {
        preCommands = await this.stageIncomingArtifacts(curJob, wf, nodeState, res)
      } catch (err) {
        curJob = this.recordSubmissionError(curJob, [nodeState.nodeId], false, err)
        continue
      }
      if (this.isDeleted(curJob.id) || this.db.getJob(curJob.id)?.status === 'cancelled') return this.db.getJob(curJob.id) ?? curJob
      curJob = await this.dispatchSingleNode(
        curJob,
        nodeState,
        res,
        wfNode.command,
        envBinding?.envActivate,
        wfNode.biasValidation,
        preCommands,
      )
    }
    return curJob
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
        `Set-Content -Path ${JSON.stringify(exitFile)} -Value $payload -Encoding UTF8`,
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
      child.unref()
      return child.pid ?? 0
    }

    const child = spawn('bash', [join(workDir, 'run.sh')], {
      cwd: workDir,
      detached: true,
      stdio: ['ignore', outFd, errFd],
    })
    closeSync(outFd)
    closeSync(errFd)
    child.unref()
    return child.pid ?? 0
  }

  async pollOnce(): Promise<void> {
    if (this.pollingInFlight || this.disposed) return
    this.pollingInFlight = true
    try {
      await this.processPendingStops().catch(() => {})
      const activeJobs = this.db.listJobs().filter((j) => isActiveJobStatus(j.status))
      if (activeJobs.length === 0) return

      // Group active nodes by resourceId for single batched query per SSH resource
      const sshGroups = new Map<string, Array<{ job: JobRecord; node: JobNodeState }>>()
      for (const job of activeJobs) {
        let changed = false
        let nextNodes = [...job.nodes]
        for (let i = 0; i < nextNodes.length; i += 1) {
          const node = nextNodes[i]
          if (!isActiveJobStatus(node.status)) continue
          const res = this.db.getResource(node.resourceId)
          if (!res) continue
          if (res.kind === 'local') {
            const exitPath = join(node.localDir, '.aimlab-exit.json')
            if (existsSync(exitPath)) {
              try {
                const parsed = JSON.parse(readFileSync(exitPath, 'utf8')) as { attemptId?: string; exitCode: number; startedAt?: string; finishedAt?: string }
                if (parsed.attemptId !== node.attemptId || !Number.isInteger(parsed.exitCode)) continue
                nextNodes[i] = {
                  ...node,
                  status: parsed.exitCode === 0 ? 'completed' : 'failed',
                  exitCode: parsed.exitCode,
                  startedAt: parsed.startedAt ?? node.startedAt,
                  finishedAt: parsed.finishedAt,
                  errorSummary: parsed.exitCode === 0 ? undefined : `Exited with code ${parsed.exitCode}`,
                }
                changed = true
              } catch {}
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
        const status = await this.ssh.checkAlive(resourceId).catch(() => null)
        if (!status || status.state !== 'connected') {
          // 2FA disconnected -> pause polling quietly while preserving lastObservedAt
          continue
        }
        const cmd = buildBatchedPollCommand(
          res.scheduler,
          entries.map((e) => ({
            nodeId: `${e.job.id}:${e.node.nodeId}`,
            schedulerJobId: e.node.schedulerJobId,
            workDir: e.node.remoteDir!,
          })),
        )
        const out = await this.ssh.exec(resourceId, cmd, { timeoutMs: 25000 }).catch(() => null)
        if (!out) continue

        // Map back per job
        const compositeNodes = entries.map((e) => ({ ...e.node, nodeId: `${e.job.id}:${e.node.nodeId}` }))
        const parsed = parseBatchedPollOutput(res.scheduler, out.stdout, compositeNodes)
        const byJob = new Map<string, JobRecord>()
        for (const e of entries) {
          const upd = parsed.get(`${e.job.id}:${e.node.nodeId}`)
          if (!upd) continue
          const cur = byJob.get(e.job.id) ?? this.db.getJob(e.job.id) ?? e.job
          const nextNodes = cur.nodes.map((n) =>
            n.nodeId === e.node.nodeId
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
    }
  }

  private async finalizeNodeUpdates(prevJob: JobRecord, nextNodes: JobNodeState[]): Promise<void> {
    if (this.isDeleted(prevJob.id)) return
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

    if (nextJob.workflowId && isActiveJobStatus(nextJob.status)) {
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
    await this.processPendingStops(resourceId).catch(() => {})
    const unknownJobs = this.db.listJobs().filter(
      (j) => j.status === 'unknown' && j.nodes.some((n) => n.resourceId === resourceId),
    )
    for (const j of unknownJobs) {
      await this.controlJob(j.id, 'reconcile').catch(() => {})
    }
    await this.pollOnce().catch(() => {})
    this.startMonitor()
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
      const sshTargets = new Map<string, { scheduler: SchedulerKind; ids: Set<string>; attempts: Set<string> }>()
      for (const node of job.nodes) {
        if (!isActiveJobStatus(node.status) && node.status !== 'unknown') continue
        const res = this.db.getResource(node.resourceId)
        if (!res) continue
        if (res.kind === 'local') {
          killLocalProcessTree(node.schedulerJobId)
        } else {
          let entry = sshTargets.get(res.id)
          if (!entry) {
            entry = { scheduler: res.scheduler, ids: new Set(), attempts: new Set() }
            sshTargets.set(res.id, entry)
          }
          if (node.schedulerJobId) entry.ids.add(node.schedulerJobId)
          if (node.attemptId) entry.attempts.add(node.attemptId)
          if (job.attemptId) entry.attempts.add(job.attemptId)
        }
      }
      for (const [resId, entry] of sshTargets) {
        const cmd = buildStopJobCommand(entry.scheduler, {
          schedulerJobIds: [...entry.ids],
          attemptIds: [...entry.attempts],
        })
        await this.ssh.exec(resId, cmd, { timeoutMs: 25000 }).catch(() => {})
      }
      return this.saveAndEmit({
        ...job,
        status: 'cancelled',
        needsAttention: false,
        nodes: job.nodes.map((n) => (isActiveJobStatus(n.status) || n.status === 'unknown' ? { ...n, status: 'cancelled' } : n)),
        updatedAt: now,
      }, job)
    }

    if (action === 'reconcile') {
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
            const match = parseReconcileOutput('direct', readFileSync(exitPath, 'utf8'), node.attemptId)
            if (match.status) {
              nextNodes[i] = {
                ...node,
                status: match.status,
                exitCode: match.exitCode ?? node.exitCode,
                startedAt: match.startedAt ?? node.startedAt,
                finishedAt: match.finishedAt ?? node.finishedAt,
                errorSummary: match.status === 'completed' ? undefined : node.errorSummary,
              }
              changed = true
            }
          }
          continue
        }
        if (!node.remoteDir) continue
        const cmd = res.scheduler === 'slurm'
          ? `squeue -h -o "%i|%T|%k" 2>/dev/null | grep ${shellQuote(node.attemptId)} || true; sacct -n -P -X -o JobID,State,ExitCode,Comment 2>/dev/null | grep ${shellQuote(node.attemptId)} || true; cat ${remotePathQuote(node.remoteDir + '/.aimlab-exit.json')} 2>/dev/null || true`
          : `bjobs -noheader -J ${shellQuote('aimlab_' + node.attemptId)} -o "jobid stat" 2>/dev/null || true; cat ${remotePathQuote(node.remoteDir + '/.aimlab-exit.json')} 2>/dev/null || true`
        const out = await this.ssh.exec(res.id, cmd, { timeoutMs: 20000 }).catch(() => null)
        if (out) {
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

    // A missing scheduler receipt cannot authorize another submit. Only an
    // observed failure (including failure before dispatch) permits a retry.
    const targetNode = nodeId ? job.nodes.find((n) => n.nodeId === nodeId) : job.nodes.find((n) => n.status === 'failed')
    if (targetNode?.status === 'unknown' || (!targetNode && job.status === 'unknown')) {
      throw new Error('提交回执待核对；请先查询调度器队列和退出记录，不能重试状态未知的节点。')
    }
    if (targetNode?.status !== 'failed') throw new Error('只有明确失败的节点可以重试。')
    const res = this.db.getResource(targetNode.resourceId)
    if (!res) throw new Error(`Resource not found: ${targetNode.resourceId}`)
    const wf = job.workflowId ? this.db.getWorkflow(job.workflowId) : null
    const wfNode = wf?.nodes.find((n) => n.id === targetNode.nodeId)
    if (wf?.edges.some((e) => e.toNodeId === targetNode.nodeId && !job.nodes.some((n) => n.nodeId === e.fromNodeId && n.status === 'completed'))) {
      throw new Error('请先完成此节点的上游作业，再重试该节点。')
    }
    const command = wfNode?.command ?? targetNode.command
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
    try {
      if (wf && wfNode) preCommands = await this.stageIncomingArtifacts(updated, wf, resetNode, res)
    } catch (err) {
      return this.recordSubmissionError(updated, [resetNode.nodeId], false, err)
    }
    if (this.isDeleted(job.id) || this.db.getJob(job.id)?.status === 'cancelled') return this.db.getJob(job.id) ?? updated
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
