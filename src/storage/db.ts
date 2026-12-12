import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  JobRecord,
  JobStatus,
  PendingJobStop,
  PluginSettings,
  ResourceRecord,
  ToolTemplate,
  WorkflowRecord,
} from '../shared/types.ts'

export const DEFAULT_SETTINGS: PluginSettings = {
  defaultResourceId: 'local',
  pollIntervalSec: 15,
  notifyOnJobDone: true,
  uiFontSize: 13,
  terminalFontSize: 13,
  defaultFlowLayout: 'graph',
  logTailLines: 200,
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.min(max, Math.max(min, Math.round(val)))
}

function normalizeSettings(raw: Partial<PluginSettings>, fallback: PluginSettings): PluginSettings {
  return {
    defaultResourceId: typeof raw.defaultResourceId === 'string' && raw.defaultResourceId ? raw.defaultResourceId : fallback.defaultResourceId,
    pollIntervalSec: clampInt(raw.pollIntervalSec, 5, 3600, fallback.pollIntervalSec),
    notifyOnJobDone: typeof raw.notifyOnJobDone === 'boolean' ? raw.notifyOnJobDone : fallback.notifyOnJobDone,
    uiFontSize: clampInt(raw.uiFontSize, 11, 18, fallback.uiFontSize),
    terminalFontSize: clampInt(raw.terminalFontSize, 10, 20, fallback.terminalFontSize),
    defaultFlowLayout: raw.defaultFlowLayout === 'overview'
      ? 'overview'
      : raw.defaultFlowLayout === 'graph'
        ? 'graph'
        : fallback.defaultFlowLayout,
    logTailLines: clampInt(raw.logTailLines, 50, 2000, fallback.logTailLines),
  }
}

export function resolveDefaultDataDir(): string {
  return process.env.AIMLAB_DATA_DIR?.trim() || join(homedir(), '.aimatterlab-full', 'science')
}

import { isActiveJobStatus, jobSortTier, sortJobsForPanel } from '../shared/job-sort.ts'
export { isActiveJobStatus, jobSortTier, sortJobsForPanel }

export class StateDatabase {
  readonly dataDir: string
  readonly dbPath: string
  readonly db: DatabaseSync
  private readonly defaultSessionMode = process.env.AIMLAB_DEFAULT_MODE === '1'

  constructor(dataDir = resolveDefaultDataDir()) {
    this.dataDir = dataDir
    mkdirSync(this.dataDir, { recursive: true })
    this.dbPath = join(this.dataDir, 'aimatterlab.db')
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA busy_timeout = 3000;')
    this.migrate()
    this.seedLocalResource()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflows_session ON workflows(session_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS session_modes (
        session_id TEXT PRIMARY KEY NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        workflow_id TEXT,
        resource_id TEXT NOT NULL,
        status TEXT NOT NULL,
        needs_attention INTEGER NOT NULL DEFAULT 0,
        submitted_at TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_submitted ON jobs(submitted_at DESC);
      CREATE TABLE IF NOT EXISTS pending_job_stops (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_stops_resource ON pending_job_stops(resource_id, created_at ASC);
    `)
  }

  private seedLocalResource(): void {
    const existing = this.getResource('local')
    if (existing) return
    const now = new Date().toISOString()
    this.upsertResource({
      id: 'local',
      name: '本机 (Local)',
      kind: 'local',
      scheduler: 'direct',
      toolEnvs: {},
      createdAt: now,
      updatedAt: now,
    })
  }

  close(): void {
    this.db.close()
  }

  transaction(write: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      write()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private readRecords<T>(sql: string, ...params: string[]): T[] {
    return this.db.prepare(sql).all(...params).map((row) => JSON.parse(row.data_json as string) as T)
  }

  private readById<T>(table: 'resources' | 'workflows' | 'jobs', id: string): T | null {
    const row = this.db.prepare(`SELECT data_json FROM ${table} WHERE id = ?`).get(id)
    return row ? JSON.parse(row.data_json as string) as T : null
  }

  // ── Resources ────────────────────────────────────────────────────────────────
  listResources(): ResourceRecord[] {
    return this.readRecords("SELECT data_json FROM resources ORDER BY CASE WHEN id = 'local' THEN 0 ELSE 1 END, updated_at DESC")
  }

  getResource(id: string): ResourceRecord | null {
    return this.readById('resources', id)
  }

  upsertResource(record: ResourceRecord): ResourceRecord {
    const next: ResourceRecord = { ...record, updatedAt: new Date().toISOString() }
    this.db.prepare(`
      INSERT INTO resources (id, name, kind, data_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        data_json = excluded.data_json,
        updated_at = excluded.updated_at
    `).run(next.id, next.name, next.kind, JSON.stringify(next), next.updatedAt)
    return next
  }

  deleteResource(id: string): boolean {
    if (id === 'local') return false
    const res = this.db.prepare('DELETE FROM resources WHERE id = ?').run(id)
    return res.changes > 0
  }

  // Full enables science for an unset session. The independent plugin stays
  // opt-in. The composer and the first prompt read the very same decision.
  getSessionMode(sessionId: string): boolean {
    if (!sessionId) return false
    const row = this.db.prepare('SELECT enabled FROM session_modes WHERE session_id = ?').get(sessionId)
    return row ? row.enabled === 1 : this.defaultSessionMode
  }

  setSessionMode(sessionId: string, enabled: boolean): boolean {
    const value = Number(enabled)
    // Do not create a record or emit a change when the default already
    // applies. Remember explicit opt-outs, even across a desktop restart.
    const result = enabled === this.defaultSessionMode
      ? this.db.prepare('UPDATE session_modes SET enabled = ? WHERE session_id = ? AND enabled != ?')
          .run(value, sessionId, value)
      : this.db.prepare(`
          INSERT INTO session_modes (session_id, enabled) VALUES (?, ?)
          ON CONFLICT(session_id) DO UPDATE SET enabled = excluded.enabled
          WHERE session_modes.enabled != excluded.enabled
        `).run(sessionId, value)
    return result.changes > 0
  }

  // ── Workflows ────────────────────────────────────────────────────────────────
  listWorkflows(sessionId?: string): WorkflowRecord[] {
    return sessionId
      ? this.readRecords('SELECT data_json FROM workflows WHERE session_id = ? ORDER BY updated_at DESC', sessionId)
      : this.readRecords('SELECT data_json FROM workflows ORDER BY updated_at DESC')
  }

  getWorkflow(id: string): WorkflowRecord | null {
    return this.readById('workflows', id)
  }

  upsertWorkflow(record: WorkflowRecord): WorkflowRecord {
    this.db.prepare(`
      INSERT INTO workflows (id, session_id, workspace_root, data_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        workspace_root = excluded.workspace_root,
        data_json = excluded.data_json,
        updated_at = excluded.updated_at
    `).run(record.id, record.sessionId, record.workspaceRoot, JSON.stringify(record), record.updatedAt)
    return record
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────────
  listJobs(filter?: { readonly sessionId?: string; readonly status?: JobStatus }): JobRecord[] {
    let sql = 'SELECT data_json FROM jobs'
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.sessionId) {
      clauses.push('session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter?.status) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    if (clauses.length > 0) {
      sql += ' WHERE ' + clauses.join(' AND ')
    }
    sql += ' ORDER BY submitted_at DESC'
    return sortJobsForPanel(this.readRecords<JobRecord>(sql, ...params))
  }

  getJob(id: string): JobRecord | null {
    return this.readById('jobs', id)
  }

  upsertJob(job: JobRecord): JobRecord {
    this.db.prepare(`
      INSERT INTO jobs (id, attempt_id, session_id, workflow_id, resource_id, status, needs_attention, submitted_at, data_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        needs_attention = excluded.needs_attention,
        data_json = excluded.data_json,
        updated_at = excluded.updated_at
    `).run(
      job.id,
      job.attemptId,
      job.sessionId,
      job.workflowId ?? null,
      job.resourceId,
      job.status,
      job.needsAttention ? 1 : 0,
      job.submittedAt,
      JSON.stringify(job),
      job.updatedAt,
    )
    return job
  }

  deleteJob(id: string): boolean {
    const res = this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id)
    return res.changes > 0
  }

  // ── Pending Background Job Stops ─────────────────────────────────────────────
  listPendingJobStops(resourceId?: string): PendingJobStop[] {
    return resourceId
      ? this.readRecords('SELECT data_json FROM pending_job_stops WHERE resource_id = ? ORDER BY created_at ASC', resourceId)
      : this.readRecords('SELECT data_json FROM pending_job_stops ORDER BY created_at ASC')
  }

  upsertPendingJobStop(stop: PendingJobStop): PendingJobStop {
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO pending_job_stops (id, job_id, resource_id, data_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        data_json = excluded.data_json,
        updated_at = excluded.updated_at
    `).run(stop.id, stop.jobId, stop.resourceId, JSON.stringify(stop), stop.createdAt, now)
    return stop
  }

  deletePendingJobStop(id: string): boolean {
    const res = this.db.prepare('DELETE FROM pending_job_stops WHERE id = ?').run(id)
    return res.changes > 0
  }

  // ── JSON Settings & Custom Tool Templates ────────────────────────────────────
  getSettings(): PluginSettings {
    const file = join(this.dataDir, 'settings.json')
    if (!existsSync(file)) return DEFAULT_SETTINGS
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PluginSettings>
      return normalizeSettings(parsed, DEFAULT_SETTINGS)
    } catch {
      return DEFAULT_SETTINGS
    }
  }

  saveSettings(patch: Partial<PluginSettings>): PluginSettings {
    const next = normalizeSettings(patch, this.getSettings())
    writeFileSync(join(this.dataDir, 'settings.json'), JSON.stringify(next, null, 2), 'utf8')
    return next
  }

  listCustomTools(): ToolTemplate[] {
    const file = join(this.dataDir, 'tools.json')
    if (!existsSync(file)) return []
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as ToolTemplate[]
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  upsertCustomTool(tool: ToolTemplate): ToolTemplate[] {
    const current = this.listCustomTools().filter((t) => t.id !== tool.id)
    const next = [{ ...tool, builtin: false }, ...current]
    writeFileSync(join(this.dataDir, 'tools.json'), JSON.stringify(next, null, 2), 'utf8')
    return next
  }
}
