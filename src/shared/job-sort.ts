import type { JobRecord, JobStatus } from './types.ts'

export function isActiveJobStatus(status: JobStatus): boolean {
  return status === 'pending' || status === 'submitting' || status === 'queued' || status === 'running'
}

export function jobSortTier(job: JobRecord): 0 | 1 | 2 {
  if (job.status === 'completed' && job.needsAttention && !job.lastViewedAt) {
    return 0
  }
  if ((job.status === 'failed' || job.status === 'unknown') && !job.errorHandled) {
    return 0
  }
  if (isActiveJobStatus(job.status)) {
    return 1
  }
  return 2
}

export function sortJobsForPanel(jobs: readonly JobRecord[]): JobRecord[] {
  return [...jobs].sort((a, b) => {
    const tierDiff = jobSortTier(a) - jobSortTier(b)
    if (tierDiff !== 0) return tierDiff
    if (tierDiff === 0 && jobSortTier(a) === 0) {
      const aErr = a.status === 'failed' || a.status === 'unknown' ? 0 : 1
      const bErr = b.status === 'failed' || b.status === 'unknown' ? 0 : 1
      if (aErr !== bErr) return aErr - bErr
    }
    return b.submittedAt.localeCompare(a.submittedAt)
  })
}
