import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JobService } from '../jobs/service.ts'
import type { AimlabEvent } from '../shared/types.ts'
import { isActiveJobStatus, resolveDefaultDataDir, StateDatabase } from '../storage/db.ts'
import { TerminalPool } from '../ssh/terminal.ts'
import { SshManager } from '../ssh/transport.ts'
import { WorkflowService } from '../workflows/service.ts'
import { resolveHostService, type DshPluginContext, type DshSystemPromptAssembleContext } from './dsh-types.ts'
import { registerAimlabHttpApi } from './http-api.ts'
import { createAimlabSkillProvider } from './skill-provider.ts'
import { registerAimlabTools } from './tools.ts'

export const name = 'aimatterlab-host'
export const inject = ['commands'] as const

export function apply(ctx: DshPluginContext): void {
  let db: StateDatabase | null = null
  let workflows: WorkflowService | null = null
  let ssh: SshManager | null = null
  let terminals: TerminalPool | null = null
  let jobs: JobService | null = null

  const listeners = new Set<(ev: AimlabEvent) => void>()
  const connectedResources = new Set<string>()
  const automaticProbes = new Set<string>()
  const emit = (ev: AimlabEvent): void => {
    for (const fn of listeners) {
      try { fn(ev) } catch {}
    }
    if (ev.type !== 'ssh.status') return
    const { resourceId, state } = ev.status
    if (state !== 'connected') {
      connectedResources.delete(resourceId)
      return
    }
    if (connectedResources.has(resourceId)) return
    connectedResources.add(resourceId)
    void getJobs().onResourceReconnected(resourceId)
    const resource = getDb().getResource(resourceId)
    if (resource?.kind !== 'ssh' || resource.clusterProbe || automaticProbes.has(resourceId)) return
    automaticProbes.add(resourceId)
    void getSsh().probeResource(resourceId).catch(() => {}).finally(() => automaticProbes.delete(resourceId))
  }
  const subscribe = (fn: (ev: AimlabEvent) => void): (() => void) => {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }

  const getDb = (): StateDatabase => (db ??= new StateDatabase())
  const getWorkflows = (): WorkflowService => (workflows ??= new WorkflowService(getDb()))
  const getSsh = (): SshManager => (ssh ??= new SshManager(getDb(), emit))
  const getTerminals = (): TerminalPool => (terminals ??= new TerminalPool(getSsh(), emit))
  const getJobs = (): JobService => {
    if (!jobs) {
      jobs = new JobService(getDb(), getSsh(), emit)
      jobs.startMonitor()
    }
    return jobs
  }

  const disposers: Array<() => void> = []

  const cleanup = (): void => {
    while (disposers.length > 0) {
      try { disposers.pop()?.() } catch {}
    }
    jobs?.stop()
    terminals?.closeAll()
    ssh?.closeAll()
    db?.close()
    jobs = null
    terminals = null
    ssh = null
    workflows = null
    db = null
    listeners.clear()
    connectedResources.clear()
    automaticProbes.clear()
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup)
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup)
  }

  // 1. /aimlab human slash command
  disposers.push(
    ctx.commands.register({
      name: 'aimlab',
      description: '查看 AIMatterLab 计算流程、计算资源 SSH 连接与作业监视状态。',
      input: { hint: 'status | resources | jobs | recover | help' },
      handler: async (invocation) => {
        const sub = invocation.rawInput.trim().split(/\s+/)[0] || 'status'
        if (sub === 'help') {
          return {
            kind: 'success',
            text: [
              '/aimlab status — 查看当前计算资源、未读/运行中作业汇总',
              '/aimlab resources — 列出已配置的本地与 SSH 计算资源',
              '/aimlab jobs — 列出全局作业状态（未读置顶）',
              '/aimlab recover — 立即同步活跃作业状态，并向队列与退出记录查询 unknown 任务的真实状态',
            ].join('\n'),
          }
        }
        const database = getDb()
        const jobSvc = getJobs()
        if (sub === 'recover') {
          await jobSvc.pollOnce()
        }
        const resources = database.listResources()
        const allJobs = jobSvc.listJobs()
        if (sub === 'resources') {
          const lines = resources.map((r) => `- ${r.id} (${r.name}, ${r.kind}/${r.scheduler}) -> ${getSsh().getStatus(r.id).state}`)
          return { kind: 'success', text: lines.join('\n') || '暂无计算资源' }
        }
        if (sub === 'jobs') {
          const lines = allJobs.slice(0, 15).map((j) => `- [${j.status}${j.needsAttention ? ' · 未读' : ''}] ${j.title} (${j.id} @ ${j.resourceId})`)
          return { kind: 'success', text: lines.join('\n') || '暂无作业记录' }
        }
        const activeCount = allJobs.filter((j) => isActiveJobStatus(j.status)).length
        const attentionCount = allJobs.filter((j) => j.needsAttention).length
        return {
          kind: 'success',
          text: `AIMatterLab 就绪 | 资源: ${resources.length} | 运行/排队作业: ${activeCount} | 待查看/异常: ${attentionCount}`,
        }
      },
    }),
  )

  // 2. Scientific bundled skills
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (sCtx) => sCtx.skills?.registerProvider(createAimlabSkillProvider))
  } else {
    const skills = resolveHostService(ctx, 'skills')
    if (skills) disposers.push(skills.registerProvider(createAimlabSkillProvider))
  }

  // 3. Three cohesive Agent tools
  const toolDeps = { workflows: getWorkflows, jobs: getJobs, ssh: getSsh, emit }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (tCtx) => registerAimlabTools(tCtx, toolDeps))
  } else if (resolveHostService(ctx, 'tools')) {
    disposers.push(registerAimlabTools(ctx, toolDeps))
  }

  // 4. Session opt-in controls the AIMatterLab guidance added to each turn.
  const runtimeAgentsText = (() => {
    try {
      return readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8').trim()
    } catch {
      return ''
    }
  })()

  const mountPrompt = (pCtx: DshPluginContext): (() => void) => {
    const sp = resolveHostService(pCtx, 'systemPrompt')
    if (!sp) return () => {}
    const guidance = {
      name: 'aimatterlab-context',
      order: 65,
      interpolate: false,
      text: ({ session, agent }: DshSystemPromptAssembleContext) => {
        const sessionId = session?.id ?? agent?.session?.id
        if (!sessionId) return ''
        const database = getDb()
        if (!database.getSessionMode(sessionId)) return ''
        const resources = database.listResources().map((r) => `${r.id}(${r.scheduler}:${getSsh().getStatus(r.id).state})`).join(', ')
        const latestWf = database.listWorkflows(sessionId)[0]
        const openAnns = latestWf ? latestWf.annotations.filter((a) => a.status !== 'resolved').length : 0
        const sessionJobs = database.listJobs({ sessionId })
        const active = sessionJobs.filter((j) => isActiveJobStatus(j.status)).length
        const unread = sessionJobs.filter((j) => j.needsAttention).length
        const dynamicLines = [
          '## 当前运行态摘要',
          `- 计算资源: ${resources || 'local'}`,
          latestWf ? `- 当前会话计算流程: ${latestWf.title} (${latestWf.id}, 节点=${latestWf.nodes.length}, 待处理批注=${openAnns})` : '- 当前会话计算流程: 暂无',
          `- 当前会话作业: 运行/排队=${active}, 未查看完成或待处理异常=${unread}`,
        ].join('\n')
        return runtimeAgentsText ? `${runtimeAgentsText}\n\n${dynamicLines}` : dynamicLines
      },
    }
    // Runtime context is refreshed at admission on DSH hosts that expose it.
    return sp.context ? sp.context({ ...guidance, required: true }) : sp.section?.(guidance) ?? (() => {})
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (pCtx) => mountPrompt(pCtx))
  } else if (resolveHostService(ctx, 'systemPrompt')) {
    disposers.push(mountPrompt(ctx))
  }

  // 5. Authenticated HTTP + SSE routes (/aimlab/*)
  disposers.push(
    registerAimlabHttpApi(ctx, {
      db: getDb,
      workflows: getWorkflows,
      jobs: getJobs,
      ssh: getSsh,
      terminals: getTerminals,
      subscribe,
      emit,
    }),
  )

  // 6. Auto-resume monitoring surviving jobs when DSH restarts
  const resumeTimer = setTimeout(() => {
    if (existsSync(join(resolveDefaultDataDir(), 'aimatterlab.db'))) {
      const jobSvc = getJobs()
      void jobSvc.pollOnce().then(() => jobSvc.startMonitor()).catch(() => {})
    }
  }, 800)
  resumeTimer.unref?.()
  disposers.push(() => clearTimeout(resumeTimer))
}
