import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  ConcreteFileRef,
  ParamSpec,
  WorkflowAnnotation,
  WorkflowEdge,
  WorkflowNode,
  WorkflowRecord,
} from '../shared/types.ts'
import type { StateDatabase } from '../storage/db.ts'
import {
  applyParamsToFile,
  parseParamsFromFile,
  safeResolveContained,
  sha256Text,
  topoSortNodes,
} from './concrete-sync.ts'

export interface UpsertWorkflowInput {
  readonly id?: string
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly title: string
  readonly summary?: string
  readonly nodes: ReadonlyArray<{
    readonly id: string
    readonly label: string
    readonly toolId: string
    readonly toolName: string
    readonly resourceId?: string
    readonly command: string
    readonly inputs?: WorkflowNode['inputs']
    readonly outputs?: WorkflowNode['outputs']
    readonly params?: readonly ParamSpec[]
    readonly concreteFiles?: ReadonlyArray<{
      readonly id: string
      readonly label: string
      readonly relativePath: string
      readonly format: 'json' | 'key_value' | 'script' | 'text'
      readonly content?: string
    }>
    readonly status?: WorkflowNode['status']
    readonly biasValidation?: WorkflowNode['biasValidation']
    readonly position?: { readonly x: number; readonly y: number }
  }>
  readonly edges?: readonly WorkflowEdge[]
  readonly resolveAnnotations?: boolean
}

export class FileConflictError extends Error {
  readonly code = 'FILE_CONFLICT'
  readonly status = 409
  readonly fileId: string
  readonly relativePath: string
  readonly expectedSha256: string
  readonly actualSha256: string

  constructor(fileId: string, relativePath: string, expectedSha256: string, actualSha256: string) {
    super(
      `Concrete file ${relativePath} changed on disk (expected ${expectedSha256.slice(0, 8)}, actual ${actualSha256.slice(0, 8)}). Reload before saving.`,
    )
    this.name = 'FileConflictError'
    this.fileId = fileId
    this.relativePath = relativePath
    this.expectedSha256 = expectedSha256
    this.actualSha256 = actualSha256
  }
}

interface ConcreteChange {
  readonly file: ConcreteFileRef
  readonly original: Buffer | null
  content: string
}

function readConcreteBytes(path: string): Buffer | null {
  try {
    return readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function persistConcreteChanges(changes: Iterable<ConcreteChange>, save: () => WorkflowRecord): WorkflowRecord {
  const staged: Array<{
    change: ConcreteChange
    replacement: string
    backup?: string
    originalMode?: number
    installed: boolean
    keepBackup?: boolean
  }> = []

  try {
    for (const change of changes) {
      if (change.content === (change.original?.toString('utf8') ?? '')) continue
      const path = change.file.absolutePath
      const parent = dirname(path)
      mkdirSync(parent, { recursive: true })
      const temporary = join(parent, `.aimlab-${randomUUID()}`)
      const entry = {
        change, replacement: `${temporary}.tmp`, installed: false,
        backup: change.original === null ? undefined : `${temporary}.bak`,
        originalMode: change.original === null ? undefined : statSync(path).mode & 0o777,
      }
      staged.push(entry)
      writeFileSync(entry.replacement, change.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      if (entry.backup && change.original) writeFileSync(entry.backup, change.original, { flag: 'wx', mode: 0o600 })
      chmodSync(entry.replacement, entry.originalMode ?? (0o666 & ~process.umask()))
    }

    for (const entry of staged) {
      const { file, original } = entry.change
      const current = readConcreteBytes(file.absolutePath)
      if (original === null ? current !== null : !current?.equals(original)) {
        throw new FileConflictError(file.id, file.relativePath, sha256Text(original?.toString('utf8') ?? ''), sha256Text(current?.toString('utf8') ?? ''))
      }
      renameSync(entry.replacement, file.absolutePath)
      entry.installed = true
    }

    return save()
  } catch (error) {
    const failures: unknown[] = []
    for (const entry of staged.reverse()) {
      if (!entry.installed) continue
      const { file, content } = entry.change
      try {
        if (!readConcreteBytes(file.absolutePath)?.equals(Buffer.from(content))) {
          throw new Error(`Concrete file ${file.relativePath} changed during save`)
        }
        if (entry.backup) {
          if (entry.originalMode !== undefined) chmodSync(entry.backup, entry.originalMode)
          renameSync(entry.backup, file.absolutePath)
        } else rmSync(file.absolutePath)
      } catch (rollbackError) {
        entry.keepBackup = true
        failures.push(new Error(`Could not restore ${file.relativePath}${entry.backup ? ` from ${entry.backup}` : ''}`, { cause: rollbackError }))
      }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Could not save or restore all concrete files')
    throw error
  } finally {
    for (const entry of staged) {
      for (const path of [entry.replacement, entry.keepBackup ? undefined : entry.backup]) {
        if (path) {
          try { rmSync(path, { force: true }) } catch { /* Keep the result of the save or rollback. */ }
        }
      }
    }
  }
}

export class WorkflowService {
  readonly db: StateDatabase

  constructor(db: StateDatabase) {
    this.db = db
  }

  private workflowDir(workspaceRoot: string, workflowId: string): string {
    return join(workspaceRoot, '.aimatterlab', 'workflows', workflowId)
  }

  private nodeDir(workspaceRoot: string, workflowId: string, nodeId: string): string {
    return join(this.workflowDir(workspaceRoot, workflowId), 'nodes', nodeId)
  }

  private materializeNodeFiles(
    workspaceRoot: string,
    workflowId: string,
    nodeId: string,
    params: readonly ParamSpec[],
    specs: ReadonlyArray<{
      readonly id: string
      readonly label: string
      readonly relativePath: string
      readonly format: 'json' | 'key_value' | 'script' | 'text'
      readonly content?: string
    }>,
    existingFiles: readonly ConcreteFileRef[],
  ): ConcreteFileRef[] {
    const baseDir = this.nodeDir(workspaceRoot, workflowId, nodeId)
    mkdirSync(baseDir, { recursive: true })
    const now = new Date().toISOString()

    return specs.map((spec) => {
      const absPath = safeResolveContained(baseDir, spec.relativePath)
      mkdirSync(dirname(absPath), { recursive: true })
      const prev = existingFiles.find((f) => f.id === spec.id || f.relativePath === spec.relativePath)
      let content = spec.content
      if (content === undefined) {
        content = existsSync(absPath) ? readFileSync(absPath, 'utf8') : spec.format === 'json' ? '{}\n' : ''
      }
      const synced = applyParamsToFile(content, params, spec.format, spec.id)
      writeFileSync(absPath, synced, 'utf8')
      return {
        id: spec.id,
        label: spec.label,
        relativePath: spec.relativePath,
        absolutePath: absPath,
        format: spec.format,
        sha256: sha256Text(synced),
        updatedAt: prev && prev.sha256 === sha256Text(synced) ? prev.updatedAt : now,
      }
    })
  }

  listWorkflows(sessionId?: string): WorkflowRecord[] {
    return this.db.listWorkflows(sessionId)
  }

  getWorkflow(workflowId: string): WorkflowRecord | null {
    return this.db.getWorkflow(workflowId)
  }

  upsertWorkflow(input: UpsertWorkflowInput): WorkflowRecord {
    const id = input.id?.trim() || `wf-${randomUUID().slice(0, 8)}`
    const existing = this.db.getWorkflow(id)
    const edges = [...(input.edges ?? [])]
    const now = new Date().toISOString()
    const defaultResourceId = this.db.getSettings().defaultResourceId || 'local'

    const rawNodes: WorkflowNode[] = input.nodes.map((n) => {
      const prevNode = existing?.nodes.find((pn) => pn.id === n.id)
      const params = [...(n.params ?? prevNode?.params ?? [])]
      const specs = n.concreteFiles ?? (prevNode?.concreteFiles ?? []).map((cf) => ({
        id: cf.id,
        label: cf.label,
        relativePath: cf.relativePath,
        format: cf.format,
      }))
      const concreteFiles = this.materializeNodeFiles(
        input.workspaceRoot,
        id,
        n.id,
        params,
        specs,
        prevNode?.concreteFiles ?? [],
      )
      return {
        id: n.id,
        label: n.label,
        toolId: n.toolId,
        toolName: n.toolName,
        resourceId: n.resourceId ?? prevNode?.resourceId ?? defaultResourceId,
        command: n.command,
        inputs: n.inputs ?? prevNode?.inputs ?? [],
        outputs: n.outputs ?? prevNode?.outputs ?? [],
        params,
        concreteFiles,
        status: n.status ?? 'ready',
        biasValidation: n.biasValidation ?? prevNode?.biasValidation,
        position: n.position ?? prevNode?.position,
      }
    })

    const orderedNodes = topoSortNodes(rawNodes, edges)
    const annotations = (existing?.annotations ?? []).map((ann) =>
      input.resolveAnnotations && ann.status !== 'resolved' ? { ...ann, status: 'resolved' as const } : ann,
    )

    const record: WorkflowRecord = {
      id,
      sessionId: input.sessionId,
      workspaceRoot: input.workspaceRoot,
      title: input.title,
      summary: input.summary ?? existing?.summary,
      revision: (existing?.revision ?? 0) + 1,
      nodes: orderedNodes,
      edges,
      annotations,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    return this.db.upsertWorkflow(record)
  }

  updateNodeParams(
    workflowId: string,
    nodeId: string,
    updates: Readonly<Record<string, string | number | boolean>>,
    modifiedBy: 'user' | 'agent' = 'user',
    opts?: { readonly force?: boolean },
  ): WorkflowRecord {
    const wf = this.db.getWorkflow(workflowId)
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`)
    const now = new Date().toISOString()
    const changes = new Map<string, ConcreteChange>()

    const nextNodes = wf.nodes.map((node) => {
      if (node.id !== nodeId) return node
      const nextParams = node.params.map((p) =>
        Object.hasOwn(updates, p.key) ? { ...p, value: updates[p.key], modifiedBy } : p,
      )
      const nextFiles = node.concreteFiles.map((file) => {
        let change = changes.get(file.absolutePath)
        if (!change) {
          const original = readConcreteBytes(file.absolutePath)
          change = { file, original, content: original?.toString('utf8') ?? '' }
          changes.set(file.absolutePath, change)
        }
        const diskSha = sha256Text(change.original?.toString('utf8') ?? '')
        if (!opts?.force && change.original !== null && file.sha256 && diskSha !== file.sha256) {
          throw new FileConflictError(file.id, file.relativePath, file.sha256, diskSha)
        }
        change.content = applyParamsToFile(change.content, nextParams, file.format, file.id)
        return file
      }).map((file) => {
        const sha = sha256Text(changes.get(file.absolutePath)!.content)
        return sha === file.sha256 ? file : { ...file, sha256: sha, updatedAt: now }
      })
      return { ...node, params: nextParams, concreteFiles: nextFiles }
    })

    return persistConcreteChanges(changes.values(), () => this.db.upsertWorkflow({
      ...wf,
      revision: wf.revision + 1,
      nodes: nextNodes,
      updatedAt: now,
    }))
  }

  readConcreteFile(workflowId: string, nodeId: string, fileId: string): {
    readonly file: ConcreteFileRef
    readonly content: string
  } {
    const wf = this.db.getWorkflow(workflowId)
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`)
    const node = wf.nodes.find((n) => n.id === nodeId)
    if (!node) throw new Error(`Node not found: ${nodeId}`)
    const file = node.concreteFiles.find((f) => f.id === fileId)
    if (!file) throw new Error(`Concrete file not found: ${fileId}`)
    const content = existsSync(file.absolutePath) ? readFileSync(file.absolutePath, 'utf8') : ''
    return { file, content }
  }

  saveConcreteFile(
    workflowId: string,
    nodeId: string,
    fileId: string,
    content: string,
    expectedSha256?: string,
  ): { readonly workflow: WorkflowRecord; readonly file: ConcreteFileRef } {
    const wf = this.db.getWorkflow(workflowId)
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`)
    const node = wf.nodes.find((n) => n.id === nodeId)
    if (!node) throw new Error(`Node not found: ${nodeId}`)
    const file = node.concreteFiles.find((f) => f.id === fileId)
    if (!file) throw new Error(`Concrete file not found: ${fileId}`)

    const diskContent = existsSync(file.absolutePath) ? readFileSync(file.absolutePath, 'utf8') : ''
    const diskSha = sha256Text(diskContent)
    if (expectedSha256 && diskSha !== expectedSha256) {
      throw new FileConflictError(file.id, file.relativePath, expectedSha256, diskSha)
    }

    mkdirSync(dirname(file.absolutePath), { recursive: true })
    writeFileSync(file.absolutePath, content, 'utf8')
    const now = new Date().toISOString()
    const nextSha = sha256Text(content)
    const nextFile: ConcreteFileRef = { ...file, sha256: nextSha, updatedAt: now }
    const nextParams = parseParamsFromFile(content, node.params, file.format, file.id)

    const nextWorkflow = this.db.upsertWorkflow({
      ...wf,
      revision: wf.revision + 1,
      nodes: wf.nodes.map((n) =>
        n.id === nodeId
          ? {
              ...n,
              params: nextParams,
              concreteFiles: n.concreteFiles.map((f) => (f.id === fileId ? nextFile : f)),
            }
          : n,
      ),
      updatedAt: now,
    })
    return { workflow: nextWorkflow, file: nextFile }
  }

  syncNodeFilesFromDisk(workflowId: string, nodeId?: string): WorkflowRecord {
    const wf = this.db.getWorkflow(workflowId)
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`)
    const now = new Date().toISOString()
    const nextNodes = wf.nodes.map((node) => {
      if (nodeId && node.id !== nodeId) return node
      let nextParams = [...node.params]
      const nextFiles = node.concreteFiles.map((file) => {
        if (!existsSync(file.absolutePath)) return file
        const content = readFileSync(file.absolutePath, 'utf8')
        nextParams = parseParamsFromFile(content, nextParams, file.format, file.id)
        const sha = sha256Text(content)
        return sha === file.sha256 ? file : { ...file, sha256: sha, updatedAt: now }
      })
      return { ...node, params: nextParams, concreteFiles: nextFiles }
    })
    return this.db.upsertWorkflow({ ...wf, revision: wf.revision + 1, nodes: nextNodes, updatedAt: now })
  }

  addAnnotation(
    workflowId: string,
    input: {
      readonly scope: WorkflowAnnotation['scope']
      readonly nodeId?: string
      readonly paramKey?: string
      readonly text: string
      readonly status?: WorkflowAnnotation['status']
    },
  ): { readonly workflow: WorkflowRecord; readonly annotation: WorkflowAnnotation } {
    const wf = this.db.getWorkflow(workflowId)
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`)
    const now = new Date().toISOString()
    const annotation: WorkflowAnnotation = {
      id: `ann-${randomUUID().slice(0, 8)}`,
      scope: input.scope,
      nodeId: input.nodeId,
      paramKey: input.paramKey,
      text: input.text.trim(),
      status: input.status ?? 'open',
      createdAt: now,
    }
    const workflow = this.db.upsertWorkflow({
      ...wf,
      annotations: [...wf.annotations, annotation],
      updatedAt: now,
    })
    return { workflow, annotation }
  }

  updateAnnotationStatus(
    workflowId: string,
    annotationId: string,
    status: WorkflowAnnotation['status'],
  ): WorkflowRecord {
    const wf = this.db.getWorkflow(workflowId)
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`)
    const now = new Date().toISOString()
    return this.db.upsertWorkflow({
      ...wf,
      annotations: wf.annotations.map((a) => (a.id === annotationId ? { ...a, status } : a)),
      updatedAt: now,
    })
  }
}
