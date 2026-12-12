import { isActiveJobStatus, isException } from '../shared/job-sort.ts'
import type { JobRecord, JobStatus, WorkflowRecord } from '../shared/types.ts'

type PillWorkflow = Pick<WorkflowRecord, 'id' | 'sessionId' | 'createdAt' | 'updatedAt'>
type PillJob = Pick<JobRecord, 'id' | 'sessionId' | 'workflowId' | 'kind' | 'submittedAt' | 'status' | 'errorHandled' | 'cancelRequestedAt'> & {
  readonly nodes: readonly { readonly status: JobStatus }[]
}

export type ComposerPillState = 'off' | 'enabled' | 'ready' | 'running' | 'exception' | 'completed'

export const COMPOSER_PILL_STATE_LABELS: Readonly<Record<ComposerPillState, string>> = {
  off: '已关闭',
  enabled: '已启用',
  ready: '已有计算流程',
  running: '计算流程运行中',
  exception: '计算流程作业异常',
  completed: '计算流程已完成',
}

export function selectComposerPillState(
  enabled: boolean,
  sessionId: string,
  workflows: readonly PillWorkflow[],
  jobs: readonly PillJob[],
): ComposerPillState {
  if (!enabled) return 'off'

  const workflowIds = new Set<string>()
  let latestWorkflow: PillWorkflow | undefined
  for (const workflow of workflows) {
    if (workflow.sessionId !== sessionId) continue
    workflowIds.add(workflow.id)
    if (!latestWorkflow || compareWorkflows(workflow, latestWorkflow) > 0) latestWorkflow = workflow
  }
  if (!latestWorkflow) return 'enabled'

  let latestSubmission: PillJob | undefined
  let running = false
  let waiting = false
  for (const job of jobs) {
    if (job.sessionId !== sessionId || job.kind !== 'workflow' || !job.workflowId || !workflowIds.has(job.workflowId)) continue
    if (job.workflowId === latestWorkflow.id && (!latestSubmission || compareSubmissions(job, latestSubmission) > 0)) {
      latestSubmission = job
    }

    // Cancellation can retain running nodes or use unknown while awaiting confirmation.
    if (job.cancelRequestedAt || job.status === 'cancelled' || job.status === 'completed') continue
    if (!job.errorHandled && (isException(job.status) || job.nodes.some((node) => isException(node.status)))) {
      return 'exception'
    }
    running ||= job.status === 'running' || job.nodes.some((node) => node.status === 'running')
    waiting ||= isActiveJobStatus(job.status) || job.nodes.some((node) => node.status === 'queued' || node.status === 'submitting')
  }

  if (running) return 'running'
  if (waiting) return 'ready'
  return latestSubmission?.status === 'completed' && !latestSubmission.cancelRequestedAt ? 'completed' : 'ready'
}

function compareWorkflows(a: PillWorkflow, b: PillWorkflow): number {
  return a.updatedAt.localeCompare(b.updatedAt) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
}

// The jobs panel prioritises alerts. Its first entry may be an older attempt.
export function selectRevisionJob<T extends Pick<JobRecord, 'id' | 'sessionId' | 'kind' | 'workflowId' | 'workflowRevision' | 'submittedAt'>>(
  workflow: Pick<WorkflowRecord, 'id' | 'sessionId' | 'revision'>,
  jobs: readonly T[],
): T | undefined {
  let latest: T | undefined
  for (const job of jobs) {
    if (job.kind !== 'workflow' || job.workflowId !== workflow.id || job.sessionId !== workflow.sessionId ||
      job.workflowRevision === undefined || job.workflowRevision !== workflow.revision) continue
    if (!latest || compareSubmissions(job, latest) > 0) latest = job
  }
  return latest
}

function compareSubmissions(a: Pick<PillJob, 'id' | 'submittedAt'>, b: Pick<PillJob, 'id' | 'submittedAt'>): number {
  return a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id)
}
