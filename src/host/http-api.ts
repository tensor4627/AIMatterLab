import { randomUUID } from 'node:crypto'
import type { JobService } from '../jobs/service.ts'
import type { AimlabEvent, ResourceRecord, ToolTemplate } from '../shared/types.ts'
import type { StateDatabase } from '../storage/db.ts'
import type { TerminalPool } from '../ssh/terminal.ts'
import { resolveTransportMode, type SshManager } from '../ssh/transport.ts'
import { FileConflictError, type WorkflowService } from '../workflows/service.ts'
import {
  resolveHostService,
  type DshHttpIncomingRequest,
  type DshHttpServerResponse,
  type DshPluginContext,
} from './dsh-types.ts'
import { getAllSkillList } from './skill-provider.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024

export interface HttpRuntimeDeps {
  readonly db: () => StateDatabase
  readonly workflows: () => WorkflowService
  readonly jobs: () => JobService
  readonly ssh: () => SshManager
  readonly terminals: () => TerminalPool
  readonly subscribe: (listener: (ev: AimlabEvent) => void) => () => void
  readonly emit: (ev: AimlabEvent) => void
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
          if (pathname === '/aimlab/mode' && method === 'GET') {
            const sessionId = requireSessionId(url.searchParams.get('sessionId'))
            sendJson(res, 200, { enabled: deps.db().getSessionMode(sessionId) })
            return
          }

          if (pathname === '/aimlab/mode' && method === 'POST') {
            const body = await readJsonBody(req)
            const sessionId = requireSessionId(body.sessionId)
            if (typeof body.enabled !== 'boolean') {
              sendJson(res, 400, { error: 'enabled must be a boolean' })
              return
            }
            const db = deps.db()
            const changed = db.setSessionMode(sessionId, body.enabled)
            const enabled = db.getSessionMode(sessionId)
            if (changed) deps.emit({ type: 'mode.updated', sessionId, enabled })
            sendJson(res, 200, { enabled })
            return
          }

          if (pathname === '/aimlab/activity' && method === 'GET') {
            const sessionId = requireSessionId(url.searchParams.get('sessionId'))
            const db = deps.db()
            sendJson(res, 200, {
              workflows: db.listWorkflows(sessionId),
              jobs: db.listJobs({ sessionId }).filter((job) => job.kind === 'workflow'),
              eventSequence,
            })
            return
          }

          // ── SSE Stream ───────────────────────────────────────────────────────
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

          // ── Bootstrap ────────────────────────────────────────────────────────
          if (pathname === '/aimlab/bootstrap' && method === 'GET') {
            const sessionId = url.searchParams.get('sessionId') || undefined
            const db = deps.db()
            const sshMgr = deps.ssh()
            const resources = db.listResources()
            const sshStatuses = resources.map((r) => sshMgr.getStatus(r.id))
            sendJson(res, 200, {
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
            })
            return
          }

          // ── Settings & Tools ─────────────────────────────────────────────────
          if (pathname === '/aimlab/settings' && method === 'POST') {
            const body = await readJsonBody(req)
            const settings = deps.db().saveSettings(body)
            deps.emit({ type: 'settings.updated', settings })
            sendJson(res, 200, { settings })
            return
          }

          if (pathname === '/aimlab/tools' && method === 'POST') {
            const body = await readJsonBody(req)
            const tool = body.tool as ToolTemplate | undefined
            if (!tool || typeof tool.id !== 'string') {
              sendJson(res, 400, { error: 'Invalid tool template' })
              return
            }
            const customTools = deps.db().upsertCustomTool(tool)
            sendJson(res, 200, { customTools })
            return
          }

          // ── Workflows ────────────────────────────────────────────────────────
          if (pathname === '/aimlab/workflows' && method === 'GET') {
            const sessionId = url.searchParams.get('sessionId') || undefined
            sendJson(res, 200, { workflows: deps.workflows().listWorkflows(sessionId) })
            return
          }

          if (pathname === '/aimlab/workflows/params' && method === 'POST') {
            const body = await readJsonBody(req)
            const workflow = deps.workflows().updateNodeParams(
              String(body.workflowId || ''),
              String(body.nodeId || ''),
              (body.updates ?? {}) as Record<string, string | number | boolean>,
              'user',
              { force: body.force === true },
            )
            deps.emit({ type: 'workflow.updated', workflow })
            sendJson(res, 200, { workflow })
            return
          }

          if (pathname === '/aimlab/workflows/sync' && method === 'POST') {
            const body = await readJsonBody(req)
            const workflow = deps.workflows().syncNodeFilesFromDisk(
              String(body.workflowId || ''),
              typeof body.nodeId === 'string' && body.nodeId ? body.nodeId : undefined,
            )
            deps.emit({ type: 'workflow.updated', workflow })
            sendJson(res, 200, { workflow })
            return
          }

          if (pathname === '/aimlab/workflows/file' && method === 'GET') {
            const workflowId = url.searchParams.get('workflowId') || ''
            const nodeId = url.searchParams.get('nodeId') || ''
            const fileId = url.searchParams.get('fileId') || ''
            const out = deps.workflows().readConcreteFile(workflowId, nodeId, fileId)
            sendJson(res, 200, out)
            return
          }

          if (pathname === '/aimlab/workflows/file' && method === 'POST') {
            const body = await readJsonBody(req)
            const out = deps.workflows().saveConcreteFile(
              String(body.workflowId || ''),
              String(body.nodeId || ''),
              String(body.fileId || ''),
              String(body.content ?? ''),
              typeof body.expectedSha256 === 'string' ? body.expectedSha256 : undefined,
            )
            deps.emit({ type: 'workflow.updated', workflow: out.workflow })
            sendJson(res, 200, out)
            return
          }

          if (pathname === '/aimlab/workflows/annotate' && method === 'POST') {
            const body = await readJsonBody(req)
            const out = deps.workflows().addAnnotation(String(body.workflowId || ''), {
              scope: (body.scope as 'workflow' | 'node' | 'param') || 'node',
              nodeId: typeof body.nodeId === 'string' ? body.nodeId : undefined,
              paramKey: typeof body.paramKey === 'string' ? body.paramKey : undefined,
              text: String(body.text || ''),
              status: (body.status as 'open' | 'sent' | 'resolved') || 'open',
            })
            deps.emit({ type: 'workflow.updated', workflow: out.workflow })
            sendJson(res, 200, out)
            return
          }

          // ── Jobs ─────────────────────────────────────────────────────────────
          if (pathname === '/aimlab/jobs' && method === 'GET') {
            sendJson(res, 200, { jobs: deps.jobs().listJobs() })
            return
          }

          if (pathname === '/aimlab/jobs/submit' && method === 'POST') {
            const body = await readJsonBody(req)
            const job = await deps.jobs().submitJob({
              sessionId: String(body.sessionId || 'default-session'),
              kind: (body.kind as 'single' | 'workflow' | 'custom') || (body.workflowId ? 'workflow' : 'single'),
              workflowId: typeof body.workflowId === 'string' ? body.workflowId : undefined,
              resourceId: typeof body.resourceId === 'string' ? body.resourceId : undefined,
              title: typeof body.title === 'string' ? body.title : undefined,
              command: typeof body.command === 'string' ? body.command : undefined,
              workDir: typeof body.workDir === 'string' ? body.workDir : undefined,
            })
            sendJson(res, 200, { job })
            return
          }

          if (pathname === '/aimlab/jobs/view' && method === 'POST') {
            const body = await readJsonBody(req)
            const job = deps.jobs().markViewed(String(body.jobId || ''))
            sendJson(res, 200, { job })
            return
          }

          if (pathname === '/aimlab/jobs/control' && method === 'POST') {
            const body = await readJsonBody(req)
            const job = await deps.jobs().controlJob(
              String(body.jobId || ''),
              (body.action as 'cancel' | 'ack_error' | 'retry' | 'reconcile') || 'ack_error',
              typeof body.nodeId === 'string' ? body.nodeId : undefined,
            )
            sendJson(res, 200, { job })
            return
          }

          if (pathname === '/aimlab/jobs/delete' && method === 'POST') {
            const body = await readJsonBody(req)
            const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : ''
            if (!jobId) {
              sendJson(res, 400, { error: 'jobId is required' })
              return
            }
            const out = deps.jobs().deleteJob(jobId)
            sendJson(res, 200, out)
            return
          }

          if (pathname === '/aimlab/jobs/logs' && method === 'GET') {
            const jobId = url.searchParams.get('jobId') || ''
            const nodeId = url.searchParams.get('nodeId') || undefined
            const tail = Number(url.searchParams.get('tail') || 200)
            const out = await deps.jobs().inspectLogs(jobId, nodeId, Number.isFinite(tail) ? tail : 200)
            sendJson(res, 200, out)
            return
          }

          if (pathname === '/aimlab/jobs/plot' && method === 'GET') {
            const jobId = url.searchParams.get('jobId') || ''
            const file = url.searchParams.get('file') || ''
            const nodeId = url.searchParams.get('nodeId') || undefined
            const out = await deps.jobs().sampleCurve(jobId, file, nodeId)
            sendJson(res, 200, out)
            return
          }

          // ── Resources & SSH ──────────────────────────────────────────────────
          if (pathname === '/aimlab/resources' && method === 'POST') {
            const body = await readJsonBody(req)
            const now = new Date().toISOString()
            const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `ssh-${randomUUID().slice(0, 8)}`
            const prev = deps.db().getResource(id)
            const nextSsh = body.ssh ? (body.ssh as ResourceRecord['ssh']) : prev?.ssh
            const sshChanged = Boolean(
              prev && nextSsh && prev.ssh && (
                prev.ssh.host !== nextSsh.host
                || prev.ssh.port !== nextSsh.port
                || prev.ssh.username !== nextSsh.username
                || prev.ssh.authMode !== nextSsh.authMode
                || Boolean(prev.ssh.bastionMenu) !== Boolean(nextSsh.bastionMenu)
                || (prev.ssh.identityFile ?? '').trim() !== (nextSsh.identityFile ?? '').trim()
                || (prev.ssh.proxyJump ?? '').trim() !== (nextSsh.proxyJump ?? '').trim()
                || (prev.ssh.preferWslControlMaster !== false) !== (nextSsh.preferWslControlMaster !== false)
              ),
            )
            if (sshChanged) {
              await deps.ssh().disconnect(id).catch(() => {})
            }
            const rec: ResourceRecord = {
              id,
              name: String(body.name || id),
              kind: id === 'local' ? 'local' : ((body.kind as 'local' | 'ssh') || 'ssh'),
              scheduler: (body.scheduler as ResourceRecord['scheduler']) || 'direct',
              ssh: nextSsh,
              schedulerDefaults: body.schedulerDefaults
                ? (body.schedulerDefaults as ResourceRecord['schedulerDefaults'])
                : prev?.schedulerDefaults,
              ...(sshChanged ? {} : prev?.clusterProbe ? { clusterProbe: prev.clusterProbe } : {}),
              toolEnvs: prev?.toolEnvs ?? {},
              createdAt: prev?.createdAt ?? now,
              updatedAt: now,
            }
            const resource = deps.db().upsertResource(rec)
            deps.emit({ type: 'resource.updated' })
            sendJson(res, 200, {
              resource,
              status: deps.ssh().getStatus(resource.id),
            })
            return
          }

          if (pathname === '/aimlab/resources/delete' && method === 'POST') {
            const body = await readJsonBody(req)
            const id = String(body.resourceId || '')
            await deps.ssh().disconnect(id).catch(() => {})
            const deleted = deps.db().deleteResource(id)
            deps.emit({ type: 'resource.updated' })
            sendJson(res, 200, { deleted })
            return
          }

          if (pathname === '/aimlab/resources/probe' && method === 'POST') {
            const body = await readJsonBody(req)
            const resourceId = String(body.resourceId || 'local')
            const out = await deps.ssh().probeResource(resourceId)
            sendJson(res, 200, out)
            return
          }

          if (pathname === '/aimlab/ssh/check' && method === 'POST') {
            const body = await readJsonBody(req)
            const status = await deps.ssh().checkAlive(String(body.resourceId || ''))
            sendJson(res, 200, { status })
            return
          }

          if (pathname === '/aimlab/ssh/activate' && method === 'POST') {
            const body = await readJsonBody(req)
            const out = await deps.terminals().activateRelay(String(body.resourceId || ''))
            sendJson(res, 200, out)
            return
          }

          if (pathname === '/aimlab/ssh/disconnect' && method === 'POST') {
            const body = await readJsonBody(req)
            const resourceId = String(body.resourceId || '')
            await deps.ssh().disconnect(resourceId)
            sendJson(res, 200, { status: deps.ssh().getStatus(resourceId) })
            return
          }

          if (pathname === '/aimlab/ssh/transfer' && method === 'POST') {
            const body = await readJsonBody(req)
            const out = await deps.ssh().transfer(String(body.resourceId || ''), {
              direction: body.direction === 'download' ? 'download' : 'upload',
              localPath: String(body.localPath || ''),
              remotePath: String(body.remotePath || ''),
            })
            sendJson(res, 200, out)
            return
          }

          // ── Embedded Terminals ───────────────────────────────────────────────
          if (pathname === '/aimlab/terminals/open' && method === 'POST') {
            const body = await readJsonBody(req)
            const term = await deps.terminals().open({
              kind: (body.kind as 'local' | 'ssh-login' | 'ssh-shell') || 'local',
              resourceId: String(body.resourceId || 'local'),
              cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
              cols: typeof body.cols === 'number' ? body.cols : undefined,
              rows: typeof body.rows === 'number' ? body.rows : undefined,
            })
            const resRec = deps.db().getResource(term.resourceId)
            sendJson(res, 200, {
              terminal: term,
              status: deps.ssh().getStatus(term.resourceId),
              transportMode: resRec?.ssh ? resolveTransportMode(resRec.ssh) : undefined,
            })
            return
          }

          if (pathname === '/aimlab/terminals/input' && method === 'POST') {
            const body = await readJsonBody(req)
            deps.terminals().writeInput(String(body.termId || ''), String(body.data || ''))
            sendJson(res, 200, { ok: true })
            return
          }

          if (pathname === '/aimlab/terminals/resize' && method === 'POST') {
            const body = await readJsonBody(req)
            deps.terminals().resize(
              String(body.termId || ''),
              Number(body.cols || 100),
              Number(body.rows || 28),
            )
            sendJson(res, 200, { ok: true })
            return
          }

          if (pathname === '/aimlab/terminals/close' && method === 'POST') {
            const body = await readJsonBody(req)
            deps.terminals().close(String(body.termId || ''))
            sendJson(res, 200, { ok: true })
            return
          }

          sendJson(res, 404, { error: `Unknown AIMatterLab endpoint: ${method} ${pathname}` })
        } catch (err) {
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
