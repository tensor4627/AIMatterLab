import type { JobNodeState, JobRecord, JobStatus } from './types.ts'

export function isActiveJobStatus(status: JobStatus): boolean {
  return status === 'partial_failed' || status === 'pending' || status === 'submitting' || status === 'queued' || status === 'running'
}

// An unknown receipt means a process could still be running on the resource.
export function mayStillRun(status: JobStatus): boolean {
  return isActiveJobStatus(status) || status === 'unknown'
}

export function hasLiveDependent(job: JobRecord, node: JobNodeState): boolean {
  return job.nodes.some((child) => child.status !== 'pending' && mayStillRun(child.status) &&
    (child.parentNodeIds?.includes(node.nodeId) ??
      job.flowEdges?.some((edge) => edge.fromNodeId === node.nodeId && edge.toNodeId === child.nodeId)))
}

export function isJobInProgress(job: JobRecord): boolean {
  return mayStillRun(job.status) || job.nodes.some((node) => node.status !== 'pending' && mayStillRun(node.status))
}

export function isException(status: JobStatus): boolean {
  return status === 'failed' || status === 'partial_failed' || status === 'unknown'
}

export function jobSortTier(job: JobRecord): 0 | 1 | 2 {
  if (job.status === 'completed' && job.needsAttention && !job.lastViewedAt) {
    return 0
  }
  if (isActiveJobStatus(job.status)) return 1
  if (isException(job.status) && !job.errorHandled) {
    return 0
  }
  return 2
}

export function sortJobsForPanel(jobs: readonly JobRecord[]): JobRecord[] {
  return [...jobs].sort((a, b) => {
    const tierA = jobSortTier(a)
    const tierB = jobSortTier(b)
    if (tierA !== tierB) return tierA - tierB
    if (tierA === 0) {
      const exceptionFirst = Number(isException(b.status)) - Number(isException(a.status))
      if (exceptionFirst !== 0) return exceptionFirst
    }
    return b.submittedAt.localeCompare(a.submittedAt)
  })
}
