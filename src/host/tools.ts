import type { JobService } from '../jobs/service.ts'
import { normalizeSlurmOptions } from '../shared/slurm.ts'
import type { AimlabEvent, ResourceRecord, ToolEnvBinding, ToolTemplate } from '../shared/types.ts'
import type { SshManager } from '../ssh/transport.ts'
import type { UpsertWorkflowInput, WorkflowService } from '../workflows/service.ts'
import { resolveHostService, type DshAgentLike, type DshPluginContext, type DshToolDefinition, type IsSessionEnabled } from './dsh-types.ts'
import { optionalString, submitJobInput } from './inputs.ts'
import { getAllSkillList, saveUserSkill, type SavedSkillKind } from './skill-provider.ts'

const slurmParameters = {
  qos: { type: 'string', description: 'Slurm --qos value, e.g. high. submit overrides only this job. save_skill sets the resource default.' },
  slurmOptions: {
    type: 'object',
    description: 'Additional Slurm long options without leading dashes, e.g. {"constraint":"a100","exclusive":true}. No shell syntax or job tracking directives.',
    additionalProperties: { anyOf: [{ type: 'string' }, { const: true }] },
  },
} as const

export interface HostServicesAccessor {
  readonly workflows: () => WorkflowService
  readonly jobs: () => JobService
  readonly ssh: () => SshManager
  readonly emit: (ev: AimlabEvent) => void
}

interface AgentServices extends HostServicesAccessor {
  readonly isEnabled: IsSessionEnabled
  readonly skillsChanged: () => void
}

function bindTool(resource: ResourceRecord, toolId: string, args: Record<string, unknown>, note?: string) {
  const previous = resource.toolEnvs[toolId]
  const status = args.verifiedStatus
  const verifiedStatus = status === 'passed' || status === 'failed' ? status : 'not_run'
  const binding: ToolEnvBinding = {
    ...previous,
    toolId,
    executable: optionalString(args.executable) ?? previous?.executable,
    envActivate: optionalString(args.envActivate) ?? previous?.envActivate,
    variables: args.variables && typeof args.variables === 'object' ? args.variables as Record<string, string> : previous?.variables,
    verifiedStatus,
    verifiedAt: verifiedStatus === 'not_run' ? undefined : new Date().toISOString(),
    note: optionalString(args.note) ?? note ?? previous?.note,
  }
  return { ...resource.toolEnvs, [toolId]: binding }
}

function renderJson(_args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }> {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function registerAimlabTools(ctx: DshPluginContext, services: AgentServices): () => void {
  const tools = resolveHostService(ctx, 'tools')
  if (!tools) return () => {}

  // A tool may already have been admitted before a user switched off the session.
  const requireSession = (agent?: DshAgentLike) => {
    if (!agent?.session || !services.isEnabled(agent)) throw new Error('当前会话未启用 AIMatterLab')
    return agent.session
  }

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
            description: 'Workflow DAG nodes with Tier 1/2 params and concreteFiles. Give inputs and outputs named ports. Set inputs[].role=user_input for user-supplied files, outputs[].role=intermediate for key artifacts or target for requested deliverables (even when consumed downstream). Use auxiliary for incidental ports. These roles only label the graph. For biasValidation.required=true provide biasValidation.command that loads and checks the artifact in the target engine. Nonzero exit stops the node.',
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
        const session = requireSession(exec.agent)
        const sessionId = session.id
        const workspaceRoot = resolveHostService(ctx, 'workingDirectory')?.get(session) || session.header?.cwd || process.cwd()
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
            optionalString(args.nodeId),
          )
          services.emit({ type: 'workflow.updated', workflow: updated })
          return toJsonSafe({ workflow: updated })
        }

        if (action === 'upsert') {
          const nodesRaw = Array.isArray(args.nodes) ? args.nodes : []
          if (nodesRaw.length === 0) throw new Error('nodes array is required for upsert')
          const saved = wfSvc.upsertWorkflow({
            id: optionalString(args.workflowId),
            sessionId,
            workspaceRoot,
            title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '科学计算流程',
            summary: optionalString(args.summary),
            nodes: nodesRaw as UpsertWorkflowInput['nodes'],
            edges: Array.isArray(args.edges) ? args.edges as UpsertWorkflowInput['edges'] : undefined,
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
          ...slurmParameters,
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
        const sessionId = requireSession(exec.agent).id
        const jobSvc = services.jobs()
        const action = String(args.action || 'list')

        if (action === 'list') {
          return toJsonSafe({ jobs: jobSvc.listJobs() })
        }
        if (action === 'submit') {
          const job = await jobSvc.submitJob(submitJobInput(sessionId, args))
          return toJsonSafe({ job })
        }
        if (action === 'inspect') {
          if (typeof args.jobId !== 'string' || !args.jobId) throw new Error('jobId is required for inspect')
          return toJsonSafe(await jobSvc.inspectLogs(
            args.jobId,
            optionalString(args.nodeId),
            typeof args.tailLines === 'number' ? args.tailLines : 200,
          ))
        }
        if (action === 'control') {
          if (typeof args.jobId !== 'string' || !args.jobId) throw new Error('jobId is required for control')
          const ca = (args.controlAction as 'cancel' | 'ack_error' | 'retry' | 'reconcile') || 'reconcile'
          const job = await jobSvc.controlJob(
            args.jobId,
            ca,
            optionalString(args.nodeId),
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
          scope: { type: 'string', enum: ['basic', 'full'], description: 'Probe scheduler and queues only (basic), or also GPU, executables, modules and Conda environments (full, default).' },
          executables: { type: 'array', items: { type: 'string' }, description: 'Additional executable names to look up on PATH in a full probe. No arguments or shell commands.' },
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
          ...slurmParameters,
          defaultPartition: { type: 'string', description: 'Confirmed Slurm default partition for resource.' },
          defaultQueue: { type: 'string', description: 'Confirmed LSF default queue for resource.' },
          account: { type: 'string', description: 'Confirmed billing/allocation account for resource.' },
          walltime: { type: 'string', description: 'Scheduler time limit for this resource.' },
          cpus: { type: 'integer', minimum: 1, description: 'Default CPU count for this resource.' },
          gpus: { type: 'integer', minimum: 0, description: 'Confirmed default GPU count for resource.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object' }, render: renderJson },
      isConcurrencySafe: (args) => {
        const a = (args as { action?: string })?.action
        return a === 'status' || a === 'probe'
      },
      async execute(rawArgs, exec) {
        requireSession(exec.agent)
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
          const updated = sshMgr.db.upsertResource({ ...resRec, toolEnvs: bindTool(resRec, toolId, args) })
          services.emit({ type: 'resource.updated' })
          return toJsonSafe({ resource: updated })
        }
        if (action === 'probe') {
          const out = await sshMgr.probeResource(resourceId, {
            scope: args.scope === 'basic' ? 'basic' : 'full',
            executables: args.executables as string[] | undefined,
          })
          return toJsonSafe({
            ...out,
            nextStep: '已有的项目约定可以继续使用。注意探测警告，仅在信息缺失或冲突时确认，按用户要求保存可复用配置。',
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
          const slurm = normalizeSlurmOptions(args, { defaults: true })
          const target = sshMgr.getResourceOrThrow(resourceId)
          const defaults = { ...slurm } as Record<string, unknown>
          for (const [arg, field] of Object.entries({ defaultPartition: 'partition', defaultQueue: 'queue', account: 'account', walltime: 'walltime' })) {
            const raw = args[arg]
            if (typeof raw === 'string') defaults[field] = raw.trim() || undefined
          }
          for (const field of ['cpus', 'gpus']) {
            const count = args[field]
            if (count === undefined) continue
            if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < (field === 'cpus' ? 1 : 0)) throw new Error('Invalid ' + field)
            defaults[field] = count
          }
          const nextDefaults = Object.keys(defaults).length ? { ...target.schedulerDefaults, ...defaults } : target.schedulerDefaults
          const savedSkill = saveUserSkill({ name: skillName, description, content, kind })
          services.skillsChanged()
          const nextToolEnvs = toolId && (typeof args.executable === 'string' || typeof args.envActivate === 'string')
            ? bindTool(target, toolId, args, `Skill: ${savedSkill.name}`)
            : target.toolEnvs

          const nextProbe = kind === 'cluster'
            ? {
                ...(target.clusterProbe ?? {
                  probedAt: new Date().toISOString(),
                  scheduler: target.scheduler,
                  queues: [],
                  queuesRaw: '',
                }),
                skillName: savedSkill.name,
              }
            : target.clusterProbe

          const updatedResource = sshMgr.db.upsertResource({
            ...target,
            schedulerDefaults: nextDefaults,
            toolEnvs: nextToolEnvs,
            clusterProbe: nextProbe,
          })
          services.emit({ type: 'resource.updated' })
          return toJsonSafe({ skill: savedSkill, resource: updatedResource })
        }
        if (action === 'exec') {
          if (typeof args.command !== 'string' || !args.command) throw new Error('command is required for exec')
          return toJsonSafe(await sshMgr.exec(resourceId, args.command, {
            cwd: optionalString(args.cwd),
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

  // Newer DSH views resolve sources by agent scope. Earlier versions select
  // conditional registrations once per model step via tools.resolve().
  if (tools.include) {
    const byName = new Map(defs.map((def) => [def.name, def]))
    return tools.include({
      get(name, scope) {
        const def = byName.get(name)
        return def && services.isEnabled(scope) ? def : undefined
      },
      getAll: (scope) => services.isEnabled(scope) ? defs : [],
    })
  }
  const disposers = defs.map((def) => tools.register(def, { when: ({ agent }) => services.isEnabled(agent) }))
  return () => {
    for (const d of disposers) {
      try { d() } catch {}
    }
  }
}
