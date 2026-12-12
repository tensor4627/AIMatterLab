import type { SubmitJobInput } from '../jobs/service.ts'
import { normalizeSlurmOptions } from '../shared/slurm.ts'

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

// The caller determines the session. Agent tools must use their invocation context.
export function submitJobInput(sessionId: string, input: Record<string, unknown>): SubmitJobInput {
  return {
    sessionId,
    ...normalizeSlurmOptions(input),
    kind: (input.kind as SubmitJobInput['kind']) || (input.workflowId ? 'workflow' : 'single'),
    workflowId: optionalString(input.workflowId),
    resourceId: optionalString(input.resourceId),
    title: optionalString(input.title),
    command: optionalString(input.command),
    workDir: optionalString(input.workDir),
  }
}
