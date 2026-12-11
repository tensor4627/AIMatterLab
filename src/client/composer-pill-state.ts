import type { JobRecord, JobStatus, WorkflowRecord } from '../shared/types.ts'

type PillWorkflow = Pick<WorkflowRecord, 'id' | 'sessionId' | 'createdAt' | 'updatedAt'>
type PillJob = Pick<JobRecord, 'id' | 'sessionId' | 'workflowId' | 'kind' | 'submittedAt' | 'status' | 'errorHandled'> & {
  readonly nodes: readonly { readonly status: JobStatus }[]
}

export type PillWorkflowStatus =
  | 'none'
  | 'ready'
  | 'pending'
  | 'submitting'
  | 'queued'
  | 'running'
  | 'failed'
  | 'unknown'
  | 'handled-failed'
  | 'handled-unknown'
  | 'completed'
  | 'cancelled'

export function selectPillWorkflowStatus(
  sessionId: string,
  workflows: readonly PillWorkflow[],
  jobs: readonly PillJob[],
): PillWorkflowStatus {
  return selectPillWorkflowActivity(sessionId, workflows, jobs).status
}

export function selectPillWorkflowActivity<T extends PillJob>(
  sessionId: string,
  workflows: readonly PillWorkflow[],
  jobs: readonly T[],
): { readonly status: PillWorkflowStatus; readonly job?: T } {
  let workflow: PillWorkflow | undefined
  const workflowIds = new Set<string>()
  for (const candidate of workflows) {
    if (candidate.sessionId !== sessionId) continue
    workflowIds.add(candidate.id)
    if (!workflow || candidate.updatedAt > workflow.updatedAt || (candidate.updatedAt === workflow.updatedAt && (
      candidate.createdAt > workflow.createdAt || (candidate.createdAt === workflow.createdAt && candidate.id > workflow.id)
    ))) workflow = candidate
  }
  if (!workflow) return { status: 'none' }

  let latest: T | undefined
  let exception: T | undefined
  let active: T | undefined
  for (const job of jobs) {
    const id = job.workflowId
    if (job.kind !== 'workflow' || job.sessionId !== sessionId || !id || !workflowIds.has(id)) continue
    if (id === workflow.id && isNewerSubmission(job, latest)) latest = job
    const status = classifyPillJob(job)
    if (status === 'failed' || status === 'unknown') {
      if (isNewerSubmission(job, exception)) exception = job
    } else if (status === 'running' || status === 'queued' || status === 'submitting' || status === 'pending') {
      if (isNewerSubmission(job, active)) active = job
    }
  }
  // A new submission does not supersede an independently running or unresolved job.
  const job = exception ?? active ?? latest
  return job ? { status: classifyPillJob(job), job } : { status: 'ready' }
}

function isNewerSubmission(candidate: PillJob, job: PillJob | undefined): boolean {
  // Acknowledging, viewing or monitoring an old job must not make it the latest submission.
  return !job || candidate.submittedAt > job.submittedAt || (candidate.submittedAt === job.submittedAt && candidate.id > job.id)
}

function classifyPillJob(job: PillJob): PillWorkflowStatus {
  // A cancelled job can retain failed node snapshots. It is no longer an active exception.
  if (job.status === 'cancelled') return 'cancelled'
  // Host aggregation is authoritative once terminal. Child snapshots can still be
  // pending/running while a failed/unknown parent awaits reconciliation.
  if (job.status === 'failed') return job.errorHandled ? 'handled-failed' : 'failed'
  if (job.status === 'unknown') return job.errorHandled ? 'handled-unknown' : 'unknown'
  if (job.status === 'completed') return 'completed'

  const hasStatus = (status: JobStatus) => job.status === status || job.nodes.some((node) => node.status === status)
  const exception = hasStatus('failed') ? 'failed' : hasStatus('unknown') ? 'unknown' : null
  if (exception && !job.errorHandled) return exception
  for (const status of ['running', 'queued', 'submitting', 'pending'] as const) {
    if (hasStatus(status)) return status
  }
  if (exception) return exception === 'failed' ? 'handled-failed' : 'handled-unknown'
  return 'ready'
}
