import { randomUUID } from 'node:crypto'
import { mayStillRun } from '../shared/job-sort.ts'
import { normalizeSlurmOptions } from '../shared/slurm.ts'
import type { AimlabEvent, ResourceRecord, ToolTemplate, TransferProgress } from '../shared/types.ts'
import type { StateDatabase } from '../storage/db.ts'
import type { TerminalPool } from '../ssh/terminal.ts'
import { resolveTransportMode, sshConnectionProfile } from '../ssh/transport.ts'
import { FileConflictError, ParameterConflictError } from '../workflows/service.ts'
import {
  resolveHostService,
  type DshHttpIncomingRequest,
  type DshHttpServerResponse,
  type DshPluginContext,
} from './dsh-types.ts'
import { optionalString, submitJobInput } from './inputs.ts'
import { getAllSkillList } from './skill-provider.ts'
import type { HostServicesAccessor } from './tools.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024

export interface HttpRuntimeDeps extends HostServicesAccessor {
  readonly db: () => StateDatabase
  readonly terminals: () => TerminalPool
  readonly subscribe: (listener: (ev: AimlabEvent) => void) => () => void
}

function sendJson(res: DshHttpServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

async function readJsonBody(
  req: DshHttpIncomingRequest & AsyncIterable<Buffer>,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.byteLength
    if (total > MAX_BODY_BYTES) throw new Error('Request body too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks, total).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function requireSessionId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error('sessionId is required')
  }
  return value
}

export function registerAimlabHttpApi(ctx: DshPluginContext, deps: HttpRuntimeDeps): () => void {
  const mount = (webCtx: DshPluginContext): (() => void) => {
    const webServer = resolveHostService(webCtx, 'webServer')
    const connection = resolveHostService(webCtx, 'connection')
    if (!webServer || !connection) return () => {}

    const rejectionFor = (req: DshHttpIncomingRequest, ownerOnly: boolean): 401 | 403 | 503 | undefined => {
      if (!ownerOnly && connection.requestRejection) return connection.requestRejection(req)
      const admission = connection.admit?.(req)
      if (!admission) return 503
      if ('rejection' in admission) return admission.rejection
      // On hosts without requestRejection, apply Connection's owner-only browser policy.
      if (admission.peer.principal.kind !== 'owner') return 403
    }

    // One resource ID must never redirect active work or a pending stop to another machine.
    const ensureIdle = (id: string) => {
      const db = deps.db()
      if (db.listPendingJobStops(id).length || db.listJobs().some((job) =>
        job.nodes.some((node) => node.resourceId === id && mayStillRun(node.status) &&
          (node.status !== 'pending' || mayStillRun(job.status))))) {
        throw new Error('此资源仍有活动作业、未知回执或待确认的停止请求。请先核对作业，或为新目标另建连接。')
      }
    }
    const detachResource = async (id: string, changesTarget = true) => {
      if (changesTarget) ensureIdle(id)
      const before = deps.db().getResource(id)
      await deps.ssh().disconnect(id)
      if (changesTarget) ensureIdle(id)
      if (before?.updatedAt !== deps.db().getResource(id)?.updatedAt) throw new Error('资源已变更，请刷新后重试。')
      for (const term of deps.terminals().list()) if (term.resourceId === id) deps.terminals().close(term.termId)
    }

    const sseClients = new Map<DshHttpServerResponse, boolean>()
    let eventSequence = 0
    const unsubscribeEvents = deps.subscribe((ev) => {
      const frame = `data: ${JSON.stringify({ ...ev, eventSequence: ++eventSequence })}\n\n`
      for (const [client, isOwner] of sseClients) {
        if (ev.type === 'mode.updated' && !isOwner) continue
        try {
          client.write?.(frame)
        } catch {
          sseClients.delete(client)
        }
      }
    })
    const heartbeat = setInterval(() => {
      for (const client of sseClients.keys()) {
        try { client.write?.(': ping\n\n') } catch { sseClients.delete(client) }
      }
    }, 20000)

    const get: Partial<Record<string, (query: URLSearchParams) => unknown>> = {
      '/aimlab/mode': (query) => {
        const sessionId = requireSessionId(query.get('sessionId'))
        return { enabled: deps.db().getSessionMode(sessionId) }
      },
      '/aimlab/activity': (query) => {
        const sessionId = requireSessionId(query.get('sessionId'))
        const db = deps.db()
        return {
          workflows: db.listWorkflows(sessionId),
          jobs: db.listJobs({ sessionId }).filter((job) => job.kind === 'workflow'),
          eventSequence,
        }
      },
      '/aimlab/bootstrap': (query) => {
        const sessionId = query.get('sessionId') || undefined
        const db = deps.db()
        const sshMgr = deps.ssh()
        const resources = db.listResources()
        const sshStatuses = resources.map((r) => sshMgr.getStatus(r.id))
        return {
          settings: db.getSettings(),
          skills: getAllSkillList(),
          customTools: db.listCustomTools(),
          resources,
          sshStatuses,
          workflows: deps.workflows().listWorkflows(sessionId),
          jobs: deps.jobs().listJobs(),
          pendingStops: deps.jobs().listPendingStops(),
          terminals: deps.terminals().list(),
          eventSequence,
        }
      },
      '/aimlab/workflows': (query) => {
        const sessionId = query.get('sessionId') || undefined
        return { workflows: deps.workflows().listWorkflows(sessionId) }
      },
      '/aimlab/workflows/file': (query) => {
        const workflowId = query.get('workflowId') || ''
        const nodeId = query.get('nodeId') || ''
        const fileId = query.get('fileId') || ''
        return deps.workflows().readConcreteFile(workflowId, nodeId, fileId)
      },
      '/aimlab/jobs': () => ({ jobs: deps.jobs().listJobs() }),
      '/aimlab/jobs/logs': (query) => {
        const jobId = query.get('jobId') || ''
        const nodeId = query.get('nodeId') || undefined
        const tail = Number(query.get('tail') || 200)
        return deps.jobs().inspectLogs(jobId, nodeId, Number.isFinite(tail) ? tail : 200)
      },
      '/aimlab/jobs/plot': (query) => {
        const jobId = query.get('jobId') || ''
        const file = query.get('file') || ''
        const nodeId = query.get('nodeId') || undefined
        return deps.jobs().sampleCurve(jobId, file, nodeId)
      },
    }

    const post: Partial<Record<string, (body: Record<string, unknown>) => unknown>> = {
      '/aimlab/mode': (body) => {
        const sessionId = requireSessionId(body.sessionId)
        if (typeof body.enabled !== 'boolean') throw new Error('enabled must be a boolean')
        const db = deps.db()
        const changed = db.setSessionMode(sessionId, body.enabled)
        const enabled = db.getSessionMode(sessionId)
        if (changed) deps.emit({ type: 'mode.updated', sessionId, enabled })
        return { enabled }
      },
      '/aimlab/settings': (body) => {
        const settings = deps.db().saveSettings(body)
        deps.emit({ type: 'settings.updated', settings })
        return { settings }
      },
      '/aimlab/tools': (body) => {
        const tool = body.tool as ToolTemplate | undefined
        if (!tool || typeof tool.id !== 'string') throw new Error('Invalid tool template')
        const customTools = deps.db().upsertCustomTool(tool)
        return { customTools }
      },
      '/aimlab/workflows/params': (body) => {
        const workflow = deps.workflows().updateNodeParams(
          String(body.workflowId || ''),
          String(body.nodeId || ''),
          (body.updates ?? {}) as Record<string, string | number | boolean>,
          'user',
          { force: body.force === true, expectedValues: body.expectedValues as Record<string, string | number | boolean> | undefined },
        )
        deps.emit({ type: 'workflow.updated', workflow })
        return { workflow }
      },
      '/aimlab/workflows/sync': (body) => {
        const workflow = deps.workflows().syncNodeFilesFromDisk(
          String(body.workflowId || ''),
          typeof body.nodeId === 'string' && body.nodeId ? body.nodeId : undefined,
        )
        deps.emit({ type: 'workflow.updated', workflow })
        return { workflow }
      },
      '/aimlab/workflows/file': (body) => {
        const out = deps.workflows().saveConcreteFile(
          String(body.workflowId || ''),
          String(body.nodeId || ''),
          String(body.fileId || ''),
          String(body.content ?? ''),
          optionalString(body.expectedSha256),
        )
        deps.emit({ type: 'workflow.updated', workflow: out.workflow })
        return out
      },
      '/aimlab/workflows/annotate': (body) => {
        const out = deps.workflows().addAnnotation(String(body.workflowId || ''), {
          scope: (body.scope as 'workflow' | 'node' | 'param') || 'node',
          nodeId: optionalString(body.nodeId),
          paramKey: optionalString(body.paramKey),
          text: String(body.text || ''),
          status: (body.status as 'open' | 'sent' | 'resolved') || 'open',
        })
        deps.emit({ type: 'workflow.updated', workflow: out.workflow })
        return out
      },
      '/aimlab/workflows/annotation-sent': (body) => {
        const workflow = deps.workflows().markAnnotationSent(String(body.workflowId || ''), String(body.annotationId || ''))
        deps.emit({ type: 'workflow.updated', workflow })
        return { workflow }
      },
      '/aimlab/jobs/submit': async (body) => {
        const job = await deps.jobs().submitJob(submitJobInput(String(body.sessionId || 'default-session'), body))
        return { job }
      },
      '/aimlab/jobs/view': (body) => {
        const job = deps.jobs().markViewed(String(body.jobId || ''))
        return { job }
      },
      '/aimlab/jobs/control': async (body) => {
        const job = await deps.jobs().controlJob(
          String(body.jobId || ''),
          (body.action as 'cancel' | 'ack_error' | 'retry' | 'reconcile') || 'ack_error',
          optionalString(body.nodeId),
        )
        return { job }
      },
      '/aimlab/jobs/delete': (body) => {
        const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
        if (!jobId) throw new Error('jobId is required')
        return deps.jobs().deleteJob(jobId)
      },
      '/aimlab/resources': async (body) => {
        const now = new Date().toISOString()
        const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `ssh-${randomUUID().slice(0, 8)}`
        const prev = deps.db().getResource(id)
        const timeout = body.probeTimeoutSeconds === undefined ? prev?.probeTimeoutSeconds : body.probeTimeoutSeconds
        if (timeout != null && (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 600)) throw new Error('探测超时须为 1 到 600 秒的整数。')
        const defaults = body.schedulerDefaults as ResourceRecord['schedulerDefaults']
        const schedulerDefaults = defaults ? { ...defaults, ...normalizeSlurmOptions(defaults, { defaults: true }) } : prev?.schedulerDefaults
        const kind = id === 'local' ? 'local' : 'ssh'
        if (body.kind !== undefined && body.kind !== kind) throw new Error('不能改变计算资源类型。')
        const scheduler = (body.scheduler as ResourceRecord['scheduler']) || prev?.scheduler || 'direct'
        if (!['slurm', 'lsf', 'direct'].includes(scheduler)) throw new Error('不支持该作业系统。')
        const nextSsh = body.ssh ? (body.ssh as ResourceRecord['ssh']) : prev?.ssh
        if (kind === 'ssh' && (!nextSsh?.host?.trim() || !nextSsh.username?.trim())) throw new Error('请填写主机地址和用户名。')
        if (nextSsh && (!Number.isInteger(nextSsh.port) || nextSsh.port < 1 || nextSsh.port > 65535 ||
          !['interactive_2fa', 'key'].includes(nextSsh.authMode))) throw new Error('请检查 SSH 端口和认证方式。')
        if (kind === 'local' && (nextSsh || scheduler !== 'direct')) throw new Error('本机资源只支持本地直接执行。')
        const sshChanged = prev?.ssh && nextSsh && sshConnectionProfile(prev.ssh) !== sshConnectionProfile(nextSsh)
        if (sshChanged) {
          const old = prev.ssh!
          const changesTarget = old.host !== nextSsh.host || old.port !== nextSsh.port || old.username !== nextSsh.username ||
            !!old.bastionMenu !== !!nextSsh.bastionMenu || (old.proxyJump ?? '').trim() !== (nextSsh.proxyJump ?? '').trim()
          await detachResource(id, changesTarget || prev.scheduler !== scheduler)
        } else if (prev && scheduler !== prev.scheduler) ensureIdle(id)
        const rec: ResourceRecord = {
          id,
          name: String(body.name || prev?.name || id),
          kind,
          scheduler,
          probeTimeoutSeconds: timeout ?? undefined,
          ssh: nextSsh,
          schedulerDefaults,
          ...(sshChanged ? {} : prev?.clusterProbe ? { clusterProbe: prev.clusterProbe } : {}),
          toolEnvs: prev?.toolEnvs ?? {},
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        }
        const resource = deps.db().upsertResource(rec)
        deps.emit({ type: 'resource.updated' })
        return {
          resource,
          status: deps.ssh().getStatus(resource.id),
        }
      },
      '/aimlab/resources/delete': async (body) => {
        const id = String(body.resourceId || '')
        if (!id || id === 'local') throw new Error('请选择要删除的 SSH 资源。')
        await detachResource(id)
        const deleted = deps.db().deleteResource(id)
        if (deleted && deps.db().getSettings().defaultResourceId === id) {
          deps.emit({ type: 'settings.updated', settings: deps.db().saveSettings({ defaultResourceId: 'local' }) })
        }
        deps.emit({ type: 'resource.updated' })
        return { deleted }
      },
      '/aimlab/resources/probe': (body) => {
        const resourceId = String(body.resourceId || 'local')
        return deps.ssh().probeResource(resourceId)
      },
      '/aimlab/ssh/check': async (body) => {
        const status = await deps.ssh().checkAlive(String(body.resourceId || ''))
        return { status }
      },
      '/aimlab/ssh/activate': (body) => (deps.terminals().activateRelay(String(body.resourceId || ''))),
      '/aimlab/ssh/disconnect': async (body) => {
        const resourceId = String(body.resourceId || '')
        await deps.ssh().disconnect(resourceId)
        return { status: deps.ssh().getStatus(resourceId) }
      },
      '/aimlab/terminals/open': async (body) => {
        const term = await deps.terminals().open({
          kind: (body.kind as 'local' | 'ssh-login' | 'ssh-shell') || 'local',
          resourceId: String(body.resourceId || 'local'),
          cwd: optionalString(body.cwd),
          cols: typeof body.cols === 'number' ? body.cols : undefined,
          rows: typeof body.rows === 'number' ? body.rows : undefined,
        })
        const resRec = deps.db().getResource(term.resourceId)
        return {
          terminal: term,
          status: deps.ssh().getStatus(term.resourceId),
          transportMode: resRec?.ssh ? resolveTransportMode(resRec.ssh) : undefined,
        }
      },
      '/aimlab/terminals/input': (body) => {
        deps.terminals().writeInput(String(body.termId || ''), String(body.data || ''))
        return { ok: true }
      },
      '/aimlab/terminals/resize': (body) => {
        deps.terminals().resize(
          String(body.termId || ''),
          Number(body.cols || 100),
          Number(body.rows || 28),
        )
        return { ok: true }
      },
      '/aimlab/terminals/close': (body) => {
        deps.terminals().close(String(body.termId || ''))
        return { ok: true }
      },
    }

    const disposePrefix = webServer.register({
      kind: 'prefix',
      path: '/aimlab',
      handler: async (req, res) => {
        const url = new URL(req.url || '/aimlab', 'http://127.0.0.1')
        const pathname = url.pathname
        const method = (req.method || 'GET').toUpperCase()
        const rejection = rejectionFor(req, pathname === '/aimlab/mode' || pathname === '/aimlab/activity')
        if (rejection !== undefined) {
          sendJson(res, rejection, { error: rejection === 503 ? 'Connection admission unavailable' : 'Unauthorized' })
          return
        }

        try {
          if (pathname === '/aimlab/events' && method === 'GET') {
            res.statusCode = 200
            res.setHeader('content-type', 'text/event-stream; charset=utf-8')
            res.setHeader('cache-control', 'no-cache, no-transform')
            res.setHeader('connection', 'keep-alive')
            res.flushHeaders?.()
            sseClients.set(res, rejectionFor(req, true) === undefined)
            res.write?.(`data: ${JSON.stringify({ type: 'ready', ts: new Date().toISOString() })}\n\n`)
            req.on?.('close', () => { sseClients.delete(res) })
            return
          }
          if (method === 'GET' && get[pathname]) return sendJson(res, 200, await get[pathname](url.searchParams))
          if (method === 'POST' && pathname === '/aimlab/ssh/transfer') {
            const body = await readJsonBody(req)
            const transfer = (onProgress?: (progress: TransferProgress) => void) =>
              deps.ssh().transfer(String(body.resourceId || ''), {
                direction: body.direction === 'download' ? 'download' : 'upload',
                localPath: String(body.localPath || ''),
                remotePath: String(body.remotePath || ''),
                onProgress,
              })
            // Stream only to the requesting view. Other API consumers keep the JSON receipt.
            if (!res.write || req.headers.accept !== 'application/x-ndjson') return sendJson(res, 200, await transfer())
            res.statusCode = 200
            res.setHeader('content-type', 'application/x-ndjson; charset=utf-8')
            res.setHeader('cache-control', 'no-store, no-transform')
            const result = await transfer((progress) => {
              // Drop stale progress while the response buffer is full. Never hold up SSH.
              if (!res.destroyed && !res.writableNeedDrain) res.write?.(JSON.stringify({ progress }) + '\n')
            }).catch((err) => ({ error: err instanceof Error ? err.message : String(err) }))
            if (!res.destroyed) res.end(JSON.stringify(result) + '\n')
            return
          }
          if (method === 'POST' && post[pathname]) return sendJson(res, 200, await post[pathname](await readJsonBody(req)))
          sendJson(res, 404, { error: `Unknown AIMatterLab endpoint: ${method} ${pathname}` })
        } catch (err) {
          if (err instanceof ParameterConflictError) {
            sendJson(res, 409, { error: err.message, code: 'FILE_CONFLICT' })
            return
          }
          if (err instanceof FileConflictError) {
            sendJson(res, 409, {
              error: err.message,
              code: err.code,
              fileId: err.fileId,
              relativePath: err.relativePath,
              expectedSha256: err.expectedSha256,
              actualSha256: err.actualSha256,
            })
            return
          }
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
        }
      },
    })

    return () => {
      clearInterval(heartbeat)
      unsubscribeEvents()
      for (const client of sseClients.keys()) {
        try { client.end() } catch {}
      }
      sseClients.clear()
      disposePrefix()
    }
  }

  const disposers: Array<() => void> = []
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (webCtx) => mount(webCtx))
  } else if (resolveHostService(ctx, 'webServer')) {
    disposers.push(mount(ctx))
  }

  return () => {
    while (disposers.length > 0) {
      try { disposers.pop()?.() } catch {}
    }
  }
}
