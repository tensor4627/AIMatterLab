export type SchedulerKind = 'direct' | 'slurm' | 'lsf'
export type SshAuthMode = 'interactive_2fa' | 'key'
export type SshConnectionState = 'disconnected' | 'authenticating' | 'connected' | 'error'
export type SshTransportMode = 'controlmaster' | 'wsl_controlmaster' | 'win_relay'

export interface ToolEnvBinding {
  readonly toolId: string
  readonly executable?: string
  readonly envActivate?: string
  readonly repositories?: Readonly<Record<string, string>>
  readonly variables?: Readonly<Record<string, string>>
  readonly verifiedStatus: 'passed' | 'failed' | 'not_run'
  readonly verifiedAt?: string
  readonly note?: string
}

export interface SshConfig {
  readonly host: string
  readonly port: number
  readonly username: string
  readonly authMode: SshAuthMode
  readonly bastionMenu?: boolean
  readonly identityFile?: string
  readonly proxyJump?: string
  readonly remoteWorkspaceRoot: string
  readonly preferWslControlMaster?: boolean
}

export interface ClusterProbeResult {
  readonly probedAt: string
  readonly scope?: 'basic' | 'full'
  readonly warnings?: readonly string[]
  readonly modules?: string
  readonly condaEnvs?: string
  readonly executables?: string
  readonly hostname?: string
  readonly scheduler: SchedulerKind
  readonly queues: readonly string[]
  readonly queuesRaw: string
  readonly gpuSummary?: string
  readonly envSummary?: string
  readonly skillName?: string
}

export interface SlurmOptions {
  readonly qos?: string
  readonly slurmOptions?: Readonly<Record<string, string | true>>
}

export interface ResourceRecord {
  readonly id: string
  readonly name: string
  readonly kind: 'local' | 'ssh'
  readonly scheduler: SchedulerKind
  readonly ssh?: SshConfig
  readonly schedulerDefaults?: SlurmOptions & {
    readonly queue?: string
    readonly partition?: string
    readonly account?: string
    readonly walltime?: string
    readonly gpus?: number
    readonly cpus?: number
  }
  readonly probeTimeoutSeconds?: number
  readonly clusterProbe?: ClusterProbeResult
  readonly toolEnvs: Readonly<Record<string, ToolEnvBinding>>
  readonly createdAt: string
  readonly updatedAt: string
}

export interface TerminalSnapshot {
  readonly termId: string
  readonly kind: 'local' | 'ssh-login' | 'ssh-shell'
  readonly resourceId: string
  readonly title: string
  readonly buffer: string
  readonly alive: boolean
  readonly outputOffset?: number
}

export interface ResourceStatusSnapshot {
  readonly resourceId: string
  readonly state: SshConnectionState
  readonly transportMode?: SshTransportMode
  readonly lastCheckedAt?: string
  readonly error?: string
}

export interface PortSpec {
  readonly name: string
  /** Display semantics only. Execution still follows the declared workflow edges. */
  readonly role?: 'user_input' | 'intermediate' | 'target' | 'auxiliary'
  readonly required?: boolean
  readonly format?: string
  readonly description?: string
}

export type ParamBinding =
  | { readonly kind: 'json_path'; readonly path: string }
  | { readonly kind: 'line_regex'; readonly pattern: string; readonly format: string }

export interface ParamSpec {
  readonly key: string
  readonly label: string
  readonly tier: 1 | 2
  readonly type: 'string' | 'number' | 'boolean' | 'select' | 'file'
  readonly value: string | number | boolean
  readonly defaultValue?: string | number | boolean
  readonly unit?: string
  readonly options?: readonly string[]
  readonly description?: string
  readonly fileRef?: string
  readonly binding?: ParamBinding
  readonly modifiedBy?: 'agent' | 'user'
}

export interface ConcreteFileRef {
  readonly id: string
  readonly label: string
  readonly relativePath: string
  readonly absolutePath: string
  readonly format: 'json' | 'key_value' | 'script' | 'text'
  readonly sha256: string
  readonly updatedAt: string
}

export interface WorkflowNode {
  readonly id: string
  readonly label: string
  readonly toolId: string
  readonly toolName: string
  readonly resourceId: string
  readonly command: string
  readonly inputs: readonly PortSpec[]
  readonly outputs: readonly PortSpec[]
  readonly params: readonly ParamSpec[]
  readonly concreteFiles: readonly ConcreteFileRef[]
  readonly status: 'ready' | 'missing_input' | 'needs_env'
  readonly biasValidation?: { readonly required: boolean; readonly explicitAoti?: boolean; readonly command?: string }
  readonly position?: { readonly x: number; readonly y: number }
}

export interface WorkflowEdge {
  readonly id: string
  readonly fromNodeId: string
  readonly fromPort: string
  readonly toNodeId: string
  readonly toPort: string
  readonly artifactName?: string
}

export interface WorkflowAnnotation {
  readonly id: string
  readonly scope: 'workflow' | 'node' | 'param'
  readonly nodeId?: string
  readonly paramKey?: string
  readonly text: string
  readonly status: 'open' | 'sent' | 'resolved'
  readonly createdAt: string
}

export interface WorkflowRecord {
  readonly id: string
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly title: string
  readonly summary?: string
  readonly revision: number
  readonly nodes: readonly WorkflowNode[]
  readonly edges: readonly WorkflowEdge[]
  readonly annotations: readonly WorkflowAnnotation[]
  readonly createdAt: string
  readonly updatedAt: string
}

export type JobNodeStatus =
  | 'pending'
  | 'submitting'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown'

export type JobStatus = JobNodeStatus | 'partial_failed'

export interface JobNodeState {
  readonly ports?: Pick<WorkflowNode, 'inputs' | 'outputs'>
  readonly executionCwd?: string
  readonly uploadDir?: string
  readonly biasValidation?: WorkflowNode['biasValidation']
  readonly parentNodeIds?: readonly string[]
  readonly nodeId: string
  readonly label: string
  readonly toolId: string
  readonly resourceId: string
  readonly scheduler: SchedulerKind
  readonly schedulerJobId?: string
  readonly attemptId: string
  readonly command?: string
  readonly localDir: string
  readonly remoteDir?: string
  readonly status: JobNodeStatus
  readonly exitCode?: number | null
  readonly paramsSnapshot: readonly ParamSpec[]
  readonly concreteFiles: readonly ConcreteFileRef[]
  readonly outputs: readonly string[]
  readonly errorSummary?: string
  readonly startedAt?: string
  readonly finishedAt?: string
}

export interface JobRecord extends SlurmOptions {
  readonly workflowRevision?: number
  readonly flowEdges?: readonly WorkflowEdge[]
  readonly id: string
  readonly attemptId: string
  readonly sessionId: string
  readonly workflowId?: string
  readonly kind: 'single' | 'workflow' | 'custom'
  readonly title: string
  readonly resourceId: string
  readonly scheduler: SchedulerKind
  readonly localDir: string
  readonly remoteDir?: string
  readonly schedulerJobId?: string
  readonly status: JobStatus
  readonly needsAttention: boolean
  readonly errorHandled: boolean
  readonly lastViewedAt: string | null
  readonly lastObservedAt: string | null
  readonly errorSummary?: string
  readonly cancelRequestedAt?: string
  readonly nodes: readonly JobNodeState[]
  readonly submittedAt: string
  readonly updatedAt: string
}

export interface ToolTemplate {
  readonly id: string
  readonly name: string
  readonly category: 'md' | 'sampling' | 'neb' | 'training' | 'analysis' | 'data' | 'custom'
  readonly version?: string
  readonly description: string
  readonly manual: string
  readonly command: string
  readonly inputs: readonly PortSpec[]
  readonly outputs: readonly PortSpec[]
  readonly params: readonly ParamSpec[]
  readonly concreteFileTemplates?: ReadonlyArray<{
    readonly id: string
    readonly label: string
    readonly relativePath: string
    readonly format: 'json' | 'key_value' | 'script' | 'text'
    readonly initialContent: string
  }>
  readonly builtin?: boolean
}

export interface PendingJobStop {
  readonly id: string
  readonly jobId: string
  readonly title: string
  readonly resourceId: string
  readonly scheduler: SchedulerKind
  readonly schedulerJobIds: readonly string[]
  readonly attemptIds: readonly string[]
  readonly unconfirmedAttemptIds?: readonly string[]
  readonly createdAt: string
  readonly lastAttemptAt?: string
  readonly lastError?: string
}

export interface PluginSettings {
  readonly defaultResourceId: string
  readonly pollIntervalSec: number
  readonly notifyOnJobDone: boolean
  readonly uiFontSize: number
  readonly terminalFontSize: number
  readonly defaultFlowLayout: 'graph' | 'overview'
  readonly logTailLines: number
}

export type AimlabEvent =
  | { readonly type: 'ready'; readonly ts: string }
  | { readonly type: 'mode.updated'; readonly sessionId: string; readonly enabled: boolean }
  | { readonly type: 'workflow.updated'; readonly workflow: WorkflowRecord }
  | { readonly type: 'job.updated'; readonly job: JobRecord }
  | { readonly type: 'job.deleted'; readonly jobId: string }
  | { readonly type: 'job.stops.updated'; readonly pendingStops: readonly PendingJobStop[] }
  | { readonly type: 'job.alert'; readonly jobId: string; readonly status: JobStatus; readonly title: string }
  | { readonly type: 'ssh.status'; readonly status: ResourceStatusSnapshot }
  | { readonly type: 'terminal.data'; readonly termId: string; readonly data: string; readonly offset?: number }
  | { readonly type: 'terminal.exit'; readonly termId: string; readonly code: number | null }
  | { readonly type: 'settings.updated'; readonly settings: PluginSettings }
  | { readonly type: 'resource.updated' }

/** Payload bytes confirmed by the transfer channel, excluding SSH framing. */
export interface TransferProgress {
  readonly stage: 'transfer' | 'archive' | 'verify'
  readonly bytes: number
  readonly totalBytes?: number
  readonly elapsedMs: number
}
