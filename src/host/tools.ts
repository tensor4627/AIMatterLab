import type { JobService } from '../jobs/service.ts'
import type { AimlabEvent, ParamSpec, ResourceRecord, ToolEnvBinding, ToolTemplate, WorkflowEdge } from '../shared/types.ts'
import type { SshManager } from '../ssh/transport.ts'
import type { WorkflowService } from '../workflows/service.ts'
import { resolveHostService, type DshAgentLike, type DshPluginContext, type DshToolDefinition } from './dsh-types.ts'
import { getAllSkillList, saveUserSkill, type SavedSkillKind } from './skill-provider.ts'

export interface HostServicesAccessor {
  readonly workflows: () => WorkflowService
  readonly jobs: () => JobService
  readonly ssh: () => SshManager
  readonly emit: (ev: AimlabEvent) => void
}

function resolveSessionContext(ctx: DshPluginContext, agentRaw: unknown): {
  readonly sessionId: string
  readonly workspaceRoot: string
} {
  const agent = agentRaw as DshAgentLike | undefined
  const wd = resolveHostService(ctx, 'workingDirectory')
  const cwd = (agent?.session && wd?.get(agent.session)) || agent?.session?.header?.cwd || process.cwd()
  const sessionId = agent?.session?.id || 'default-session'
  return { sessionId, workspaceRoot: cwd }
}

function renderJson(_args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }> {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function registerAimlabTools(ctx: DshPluginContext, services: HostServicesAccessor): () => void {
  const tools = resolveHostService(ctx, 'tools')
  if (!tools) return () => {}

  const defs: DshToolDefinition[] = [
    {
      name: 'aimlab_workflow',
      description: 'Manage AIMatterLab scientific calculation workflows (DAG), Tier 1/2 parameters, concrete executable files, review annotations, and reusable tool templates.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'upsert', 'sync_file', 'list_tools', 'save_tool'] },
          workflowId: { type: 'string', description: 'Workflow ID (optional for get/upsert).' },
          nodeId: { type: 'string', description: 'Target node ID (for sync_file).' },
          title: { type: 'string', description: 'Workflow title (for upsert).' },
          summary: { type: 'string', description: 'Short workflow description.' },
          nodes: {
            type: 'array',
            description: 'Workflow DAG nodes with Tier 1/2 params and concreteFiles.',
            items: { type: 'object' },
          },
          edges: {
            type: 'array',
            description: 'Directed edges connecting fromNodeId/fromPort to toNodeId/toPort.',
            items: { type: 'object' },
          },
          resolveAnnotations: {
            type: 'boolean',
            description: 'Set true when this upsert resolves pending user review annotations.',
          },
          tool: {
            type: 'object',
            description: 'Reusable custom ToolTemplate definition (for action=save_tool).',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object' }, render: renderJson },
      isConcurrencySafe: (args) => {
        const a = (args as { action?: string })?.action
        return a === 'get' || a === 'list_tools'
      },
      async execute(rawArgs, exec) {
        const args = (rawArgs ?? {}) as Record<string, unknown>
        const { sessionId, workspaceRoot } = resolveSessionContext(ctx, exec.agent)
        const wfSvc = services.workflows()
        const action = String(args.action || 'get')

        if (action === 'list_tools') {
          return toJsonSafe({
            skills: getAllSkillList(),
            customTools: wfSvc.db.listCustomTools(),
          })
        }

        if (action === 'save_tool') {
          const tool = args.tool as ToolTemplate | undefined
          if (!tool || typeof tool.id !== 'string' || !tool.id.trim()) {
            throw new Error('Valid tool object with id is required for save_tool')
          }
          const customTools = wfSvc.db.upsertCustomTool(tool)
          return toJsonSafe({ customTools })
        }

        if (action === 'get') {
          if (typeof args.workflowId === 'string' && args.workflowId) {
            return toJsonSafe({ workflow: wfSvc.getWorkflow(args.workflowId) })
          }
          return toJsonSafe({ workflows: wfSvc.listWorkflows(sessionId) })
        }

        if (action === 'sync_file') {
          if (typeof args.workflowId !== 'string' || !args.workflowId) {
            throw new Error('workflowId is required for sync_file')
          }
          const updated = wfSvc.syncNodeFilesFromDisk(
            args.workflowId,
            typeof args.nodeId === 'string' ? args.nodeId : undefined,
          )
          services.emit({ type: 'workflow.updated', workflow: updated })
          return toJsonSafe({ workflow: updated })
        }

        if (action === 'upsert') {
          const nodesRaw = Array.isArray(args.nodes) ? args.nodes : []
          if (nodesRaw.length === 0) throw new Error('nodes array is required for upsert')
          const saved = wfSvc.upsertWorkflow({
            id: typeof args.workflowId === 'string' ? args.workflowId : undefined,
            sessionId,
            workspaceRoot,
            title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '科学计算流程',
            summary: typeof args.summary === 'string' ? args.summary : undefined,
            nodes: nodesRaw as ReadonlyArray<{
              id: string
              label: string
              toolId: string
              toolName: string
              resourceId?: string
              command: string
              inputs?: Array<{ name: string; required?: boolean; format?: string; description?: string }>
              outputs?: Array<{ name: string; required?: boolean; format?: string; description?: string }>
              params?: ParamSpec[]
              concreteFiles?: Array<{
                id: string
                label: string
                relativePath: string
                format: 'json' | 'key_value' | 'script' | 'text'
                content?: string
              }>
              status?: 'ready' | 'missing_input' | 'needs_env'
              biasValidation?: { required: boolean; explicitAoti?: boolean }
              position?: { x: number; y: number }
            }>,
            edges: (Array.isArray(args.edges) ? args.edges : []) as WorkflowEdge[],
            resolveAnnotations: args.resolveAnnotations === true,
          })
          services.emit({ type: 'workflow.updated', workflow: saved })
          return toJsonSafe({ workflow: saved })
        }

        throw new Error(`Unsupported aimlab_workflow action: ${action}`)
      },
    },
    {
      name: 'aimlab_job',
      description: 'Submit, list, inspect logs/outputs, control (cancel/retry/ack_error/reconcile), and delete (with background stop for active jobs) local or cluster (Slurm/LSF/SSH) jobs and DAG workflows.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['submit', 'list', 'inspect', 'control', 'delete'] },
          kind: { type: 'string', enum: ['workflow', 'single', 'custom'] },
          workflowId: { type: 'string' },
          jobId: { type: 'string' },
          nodeId: { type: 'string' },
          resourceId: { type: 'string' },
          title: { type: 'string' },
          command: { type: 'string' },
          workDir: { type: 'string' },
          tailLines: { type: 'integer' },
          controlAction: { type: 'string', enum: ['cancel', 'ack_error', 'retry', 'reconcile'] },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object' }, render: renderJson },
      isConcurrencySafe: (args) => {
        const a = (args as { action?: string })?.action
        return a === 'list' || a === 'inspect'
      },
      async execute(rawArgs, exec) {
        const args = (rawArgs ?? {}) as Record<string, unknown>
        const { sessionId } = resolveSessionContext(ctx, exec.agent)
        const jobSvc = services.jobs()
        const action = String(args.action || 'list')

        if (action === 'list') {
          return toJsonSafe({ jobs: jobSvc.listJobs() })
        }
        if (action === 'submit') {
          const job = await jobSvc.submitJob({
            sessionId,
            kind: (args.kind as 'workflow' | 'single' | 'custom') || (args.workflowId ? 'workflow' : 'single'),
            workflowId: typeof args.workflowId === 'string' ? args.workflowId : undefined,
            resourceId: typeof args.resourceId === 'string' ? args.resourceId : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
            command: typeof args.command === 'string' ? args.command : undefined,
            workDir: typeof args.workDir === 'string' ? args.workDir : undefined,
          })
          return toJsonSafe({ job })
        }
        if (action === 'inspect') {
          if (typeof args.jobId !== 'string' || !args.jobId) throw new Error('jobId is required for inspect')
          return toJsonSafe(await jobSvc.inspectLogs(
            args.jobId,
            typeof args.nodeId === 'string' ? args.nodeId : undefined,
            typeof args.tailLines === 'number' ? args.tailLines : 200,
          ))
        }
        if (action === 'control') {
          if (typeof args.jobId !== 'string' || !args.jobId) throw new Error('jobId is required for control')
          const ca = (args.controlAction as 'cancel' | 'ack_error' | 'retry' | 'reconcile') || 'reconcile'
          const job = await jobSvc.controlJob(
            args.jobId,
            ca,
            typeof args.nodeId === 'string' ? args.nodeId : undefined,
          )
          return toJsonSafe({ job })
        }
        if (action === 'delete') {
          if (typeof args.jobId !== 'string' || !args.jobId) throw new Error('jobId is required for delete')
          return toJsonSafe(jobSvc.deleteJob(args.jobId))
        }
        throw new Error(`Unsupported aimlab_job action: ${action}`)
      },
    },
    {
      name: 'aimlab_ssh',
      description: 'Check SSH/resource status, probe cluster scheduler/queues/tools after login, bind environments, persist reusable cluster/tool skills, execute remote commands, or transfer files.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'exec', 'transfer', 'bind_env', 'probe', 'save_skill'] },
          resourceId: { type: 'string', description: 'Target resource ID (e.g. "local" or SSH resource ID).' },
          command: { type: 'string', description: 'Shell command for action=exec.' },
          cwd: { type: 'string', description: 'Working directory for action=exec.' },
          direction: { type: 'string', enum: ['upload', 'download'] },
          localPath: { type: 'string' },
          remotePath: { type: 'string' },
          toolId: { type: 'string', description: 'Tool ID (for action=bind_env or save_skill).' },
          executable: { type: 'string', description: 'Resolved executable path on resource (for bind_env/save_skill).' },
          envActivate: { type: 'string', description: 'Shell activation snippet e.g. conda/module load (for bind_env/save_skill).' },
          variables: { type: 'object', description: 'Environment variables map (for bind_env).' },
          verifiedStatus: { type: 'string', enum: ['passed', 'failed', 'not_run'] },
          note: { type: 'string' },
          kind: { type: 'string', enum: ['cluster', 'tool', 'workflow'], description: 'Skill kind for action=save_skill.' },
          skillName: { type: 'string', description: 'Unique skill identifier (for action=save_skill).' },
          description: { type: 'string', description: 'Short summary for skill trigger (for action=save_skill).' },
          content: { type: 'string', description: 'Markdown body of the reusable skill (for action=save_skill).' },
          defaultPartition: { type: 'string', description: 'Confirmed Slurm default partition for resource.' },
          defaultQueue: { type: 'string', description: 'Confirmed LSF default queue for resource.' },
          account: { type: 'string', description: 'Confirmed billing/allocation account for resource.' },
          gpus: { type: 'number', description: 'Confirmed default GPU count for resource.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object' }, render: renderJson },
      isConcurrencySafe: (args) => {
        const a = (args as { action?: string })?.action
        return a === 'status' || a === 'probe'
      },
      async execute(rawArgs) {
        const args = (rawArgs ?? {}) as Record<string, unknown>
        const sshMgr = services.ssh()
        const action = String(args.action || 'status')

        if (action === 'status') {
          const target = typeof args.resourceId === 'string' ? args.resourceId.trim() : ''
          const resources = target ? [sshMgr.getResourceOrThrow(target)] : sshMgr.db.listResources()
          const snapshots = await Promise.all(resources.map(async (r) => ({
            ...r,
            status: r.kind === 'ssh'
              ? await sshMgr.checkAlive(r.id, { autoConnect: false }).catch(() => sshMgr.getStatus(r.id))
              : sshMgr.getStatus(r.id),
          })))
          return toJsonSafe({ resources: snapshots })
        }
        const resourceId = typeof args.resourceId === 'string' ? args.resourceId : 'local'
        if (action === 'bind_env') {
          const toolId = typeof args.toolId === 'string' ? args.toolId.trim() : ''
          if (!toolId) throw new Error('toolId is required for bind_env')
          const resRec = sshMgr.getResourceOrThrow(resourceId)
          const now = new Date().toISOString()
          const verifiedStatus = (args.verifiedStatus as ToolEnvBinding['verifiedStatus']) || 'not_run'
          const binding: ToolEnvBinding = {
            toolId,
            executable: typeof args.executable === 'string' ? args.executable : undefined,
            envActivate: typeof args.envActivate === 'string' ? args.envActivate : undefined,
            variables: args.variables && typeof args.variables === 'object' ? (args.variables as Record<string, string>) : undefined,
            verifiedStatus,
            verifiedAt: verifiedStatus === 'not_run' ? undefined : now,
            note: typeof args.note === 'string' ? args.note : undefined,
          }
          const updated = sshMgr.db.upsertResource({
            ...resRec,
            toolEnvs: { ...resRec.toolEnvs, [toolId]: binding },
          })
          services.emit({ type: 'resource.updated' })
          return toJsonSafe({ resource: updated })
        }
        if (action === 'probe') {
          const out = await sshMgr.probeResource(resourceId)
          return toJsonSafe({
            ...out,
            nextStep: '请结合探测到的作业系统、队列/分区和已有软件环境，与用户确认常用队列或工具安装路径后，用 action="save_skill" 沉淀为可复用 Skill。',
          })
        }
        if (action === 'save_skill') {
          const content = typeof args.content === 'string' ? args.content.trim() : ''
          if (!content) throw new Error('content is required for save_skill')
          const toolId = typeof args.toolId === 'string' ? args.toolId.trim() : ''
          const kind: SavedSkillKind =
            args.kind === 'cluster' || args.kind === 'tool' || args.kind === 'workflow'
              ? args.kind
              : toolId
                ? 'tool'
                : 'cluster'
          const skillName =
            (typeof args.skillName === 'string' && args.skillName.trim())
            || (kind === 'tool' && toolId ? `tool-${toolId}-${resourceId}` : `cluster-${resourceId}`)
          const description = typeof args.description === 'string' && args.description.trim()
            ? args.description.trim()
            : kind === 'cluster'
              ? `集群 ${resourceId} 作业系统、常用队列与环境配置规范。`
              : `工具 ${toolId || skillName} 在 ${resourceId} 的安装、环境激活与运行规范。`
          const savedSkill = saveUserSkill({ name: skillName, description, content, kind })

          let updatedResource: ResourceRecord | null = sshMgr.db.getResource(resourceId)
          if (updatedResource) {
            const hasSchedUpdates =
              typeof args.defaultPartition === 'string'
              || typeof args.defaultQueue === 'string'
              || typeof args.account === 'string'
              || typeof args.gpus === 'number'
            const nextDefaults = hasSchedUpdates
              ? {
                  ...updatedResource.schedulerDefaults,
                  ...(typeof args.defaultPartition === 'string' ? { partition: args.defaultPartition.trim() || undefined } : {}),
                  ...(typeof args.defaultQueue === 'string' ? { queue: args.defaultQueue.trim() || undefined } : {}),
                  ...(typeof args.account === 'string' ? { account: args.account.trim() || undefined } : {}),
                  ...(typeof args.gpus === 'number' && Number.isFinite(args.gpus) ? { gpus: args.gpus } : {}),
                }
              : updatedResource.schedulerDefaults

            const nextToolEnvs = toolId && (typeof args.executable === 'string' || typeof args.envActivate === 'string')
              ? {
                  ...updatedResource.toolEnvs,
                  [toolId]: {
                    toolId,
                    executable: typeof args.executable === 'string' ? args.executable : updatedResource.toolEnvs[toolId]?.executable,
                    envActivate: typeof args.envActivate === 'string' ? args.envActivate : updatedResource.toolEnvs[toolId]?.envActivate,
                    verifiedStatus: (args.verifiedStatus as ToolEnvBinding['verifiedStatus']) || 'passed',
                    verifiedAt: new Date().toISOString(),
                    note: typeof args.note === 'string' ? args.note : `Skill: ${savedSkill.name}`,
                  },
                }
              : updatedResource.toolEnvs

            const nextProbe = kind === 'cluster'
              ? {
                  ...(updatedResource.clusterProbe ?? {
                    probedAt: new Date().toISOString(),
                    scheduler: updatedResource.scheduler,
                    queues: [],
                    queuesRaw: '',
                  }),
                  skillName: savedSkill.name,
                }
              : updatedResource.clusterProbe

            updatedResource = sshMgr.db.upsertResource({
              ...updatedResource,
              schedulerDefaults: nextDefaults,
              toolEnvs: nextToolEnvs,
              clusterProbe: nextProbe,
            })
          }
          services.emit({ type: 'resource.updated' })
          return toJsonSafe({ skill: savedSkill, resource: updatedResource })
        }
        if (action === 'exec') {
          if (typeof args.command !== 'string' || !args.command) throw new Error('command is required for exec')
          return toJsonSafe(await sshMgr.exec(resourceId, args.command, {
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            maxOutputBytes: 8192,
          }))
        }
        if (action === 'transfer') {
          if (typeof args.localPath !== 'string' || typeof args.remotePath !== 'string') {
            throw new Error('localPath and remotePath are required for transfer')
          }
          const direction = args.direction === 'download' ? 'download' : 'upload'
          return toJsonSafe(await sshMgr.transfer(resourceId, {
            direction,
            localPath: args.localPath,
            remotePath: args.remotePath,
          }))
        }
        throw new Error(`Unsupported aimlab_ssh action: ${action}`)
      },
    },
  ]

  const disposers = defs.map((def) => tools.register(def))
  return () => {
    for (const d of disposers) {
      try { d() } catch {}
    }
  }
}
