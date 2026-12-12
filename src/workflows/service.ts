import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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

type ConcreteFileSpec = Pick<ConcreteFileRef, 'id' | 'label' | 'relativePath' | 'format'> & {
  readonly content?: string
}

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
    readonly concreteFiles?: readonly ConcreteFileSpec[]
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

export class ParameterConflictError extends Error {}

function checkId(id: string): void {
  if (!id?.trim() || id === '.' || id === '..' || /[\\/:"\x00-\x1f]/.test(id)) throw new Error('Invalid workflow or node ID: ' + id)
}

export function nodeFolder(root: string, workflowId: string, nodeId: string): string {
  checkId(workflowId)
  checkId(nodeId)
  return safeResolveContained(root, `.aimatterlab/workflows/${workflowId}/nodes/${nodeId}`)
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
      if (change.content === change.original?.toString('utf8')) continue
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

  private prepareFiles(
    changes: Map<string, ConcreteChange>, baseDir: string, now: string,
    params: readonly ParamSpec[], specs: readonly ConcreteFileSpec[], existing: readonly ConcreteFileRef[], force = false,
  ): ConcreteFileRef[] {
    const files = specs.map((spec): ConcreteFileRef => {
      const absolutePath = safeResolveContained(baseDir, spec.relativePath)
      const prev = existing.find((f) => f.absolutePath === absolutePath)
      const file = { id: spec.id, label: spec.label, relativePath: spec.relativePath, format: spec.format,
        absolutePath, sha256: prev?.sha256 ?? '', updatedAt: prev?.updatedAt ?? now }
      let change = changes.get(absolutePath)
      if (!change) {
        const original = readConcreteBytes(absolutePath)
        const text = original?.toString('utf8')
        if (!force && prev?.sha256 && (text === undefined || sha256Text(text) !== prev.sha256)) {
          throw new FileConflictError(file.id, file.relativePath, prev.sha256, sha256Text(text ?? ''))
        }
        change = { file, original, content: spec.content ?? text ?? (spec.format === 'json' ? '{}\n' : '') }
        changes.set(absolutePath, change)
      }
      change.content = applyParamsToFile(change.content, params, spec.format, spec.id)
      return file
    })
    return files.map((file) => {
      const sha256 = sha256Text(changes.get(file.absolutePath)!.content)
      return file.sha256 === sha256 ? file : { ...file, sha256, updatedAt: now }
    })
  }

  listWorkflows(sessionId?: string): WorkflowRecord[] {
    return this.db.listWorkflows(sessionId)
  }

  getWorkflow(workflowId: string): WorkflowRecord | null {
    return this.db.getWorkflow(workflowId)
  }

  private requireWorkflow(workflowId: string): WorkflowRecord {
    const wf = this.db.getWorkflow(workflowId)
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`)
    return wf
  }

  upsertWorkflow(input: UpsertWorkflowInput): WorkflowRecord {
    const id = input.id?.trim() || `wf-${randomUUID().slice(0, 8)}`
    const existing = this.db.getWorkflow(id)
    checkId(id)
    if (existing && (existing.sessionId !== input.sessionId || resolve(existing.workspaceRoot) !== resolve(input.workspaceRoot))) {
      throw new Error('此流程 ID 已属于其他会话或工作区，请使用新的流程 ID。')
    }
    const changes = new Map<string, ConcreteChange>()
    const edges = [...(input.edges ?? existing?.edges ?? [])]
    const now = new Date().toISOString()
    const defaultResourceId = this.db.getSettings().defaultResourceId || 'local'

    const rawNodes: WorkflowNode[] = input.nodes.map((n) => {
      const prevNode = existing?.nodes.find((pn) => pn.id === n.id)
      const params = [...(n.params ?? prevNode?.params ?? [])]
      const base = nodeFolder(input.workspaceRoot, id, n.id)
      const specs = n.concreteFiles ?? prevNode?.concreteFiles ?? []
      if (new Set(specs.map((file) => file.id)).size !== specs.length || new Set(params.map((p) => p.key)).size !== params.length) {
        throw new Error('节点的文件 ID 和参数名必须各自唯一。')
      }
      const concreteFiles = this.prepareFiles(changes, base, now, params, specs, prevNode?.concreteFiles ?? [])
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
        status: n.status ?? prevNode?.status ?? 'ready',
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
    return persistConcreteChanges(changes.values(), () => this.db.upsertWorkflow(record))
  }

  updateNodeParams(
    workflowId: string,
    nodeId: string,
    updates: Readonly<Record<string, string | number | boolean>>,
    modifiedBy: 'user' | 'agent' = 'user',
    opts?: { readonly force?: boolean; readonly expectedValues?: Readonly<Record<string, ParamSpec['value']>> },
  ): WorkflowRecord {
    const wf = this.requireWorkflow(workflowId)
    const now = new Date().toISOString()
    const changes = new Map<string, ConcreteChange>()

    const node = wf.nodes.find((n) => n.id === nodeId)
    if (!node) throw new Error('Node not found: ' + nodeId)
    for (const key of Object.keys(updates)) {
      const param = node.params.find((p) => p.key === key)
      const expected = opts?.expectedValues
      if (!param || (expected && (!Object.hasOwn(expected, key) || expected[key] !== param.value))) {
        throw new ParameterConflictError(`参数 ${key} 已变化或已移除，请重新加载后核对。`)
      }
    }
    const params = node.params.map((p) => Object.hasOwn(updates, p.key) ? { ...p, value: updates[p.key], modifiedBy } : p)
    const base = nodeFolder(wf.workspaceRoot, wf.id, node.id)
    const concreteFiles = this.prepareFiles(changes, base, now, params, node.concreteFiles, node.concreteFiles, opts?.force)
    const nextNodes = wf.nodes.map((n) => n === node ? { ...node, params, concreteFiles } : n)
    return persistConcreteChanges(changes.values(), () => this.db.upsertWorkflow({
      ...wf,
      revision: wf.revision + 1,
      nodes: nextNodes,
      updatedAt: now,
    }))
  }

  private loadConcreteFile(workflowId: string, nodeId: string, fileId: string) {
    const wf = this.requireWorkflow(workflowId)
    const node = wf.nodes.find((n) => n.id === nodeId)
    if (!node) throw new Error(`Node not found: ${nodeId}`)
    const file = node.concreteFiles.find((f) => f.id === fileId)
    if (!file) throw new Error(`Concrete file not found: ${fileId}`)
    const path = safeResolveContained(nodeFolder(wf.workspaceRoot, wf.id, node.id), file.relativePath)
    if (path !== file.absolutePath) throw new Error('文件路径与当前工作区不一致。')
    const original = readConcreteBytes(path)
    const content = original?.toString('utf8') ?? ''
    return { wf, node, file, content, original }
  }

  readConcreteFile(workflowId: string, nodeId: string, fileId: string): {
    readonly file: ConcreteFileRef
    readonly content: string
  } {
    const { file, content } = this.loadConcreteFile(workflowId, nodeId, fileId)
    return { file: { ...file, sha256: sha256Text(content) }, content }
  }

  saveConcreteFile(
    workflowId: string,
    nodeId: string,
    fileId: string,
    content: string,
    expectedSha256?: string,
  ): { readonly workflow: WorkflowRecord; readonly file: ConcreteFileRef } {
    const { wf, node, file, original, content: diskContent } = this.loadConcreteFile(workflowId, nodeId, fileId)
    const diskSha = sha256Text(diskContent)
    const expected = expectedSha256 ?? file.sha256
    if (diskSha !== expected) throw new FileConflictError(file.id, file.relativePath, expected, diskSha)
    const now = new Date().toISOString()
    const nextSha = sha256Text(content)
    const nextFile: ConcreteFileRef = { ...file, sha256: nextSha, updatedAt: now }
    let params = node.params
    const concreteFiles = node.concreteFiles.map((ref) => {
      if (ref.absolutePath !== file.absolutePath) return ref
      params = parseParamsFromFile(content, params, ref.format, ref.id)
      return { ...ref, sha256: nextSha, updatedAt: now }
    })
    const nextWorkflow = persistConcreteChanges([{ file, original, content }], () => this.db.upsertWorkflow({
      ...wf, revision: wf.revision + 1, updatedAt: now,
      nodes: wf.nodes.map((n) => n === node ? { ...node, params, concreteFiles } : n),
    }))
    return { workflow: nextWorkflow, file: nextFile }
  }

  syncNodeFilesFromDisk(workflowId: string, nodeId?: string): WorkflowRecord {
    const wf = this.requireWorkflow(workflowId)
    const now = new Date().toISOString()
    const nextNodes = wf.nodes.map((node) => {
      if (nodeId && node.id !== nodeId) return node
      let nextParams = [...node.params]
      const nextFiles = node.concreteFiles.map((file) => {
        const path = safeResolveContained(nodeFolder(wf.workspaceRoot, wf.id, node.id), file.relativePath)
        if (path !== file.absolutePath || !existsSync(path)) throw new Error('找不到当前工作区的文件 ' + file.relativePath)
        const content = readFileSync(path, 'utf8')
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
    const wf = this.requireWorkflow(workflowId)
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

  markAnnotationSent(workflowId: string, annotationId: string): WorkflowRecord {
    const wf = this.requireWorkflow(workflowId)
    const annotation = wf.annotations.find((a) => a.id === annotationId)
    if (!annotation) throw new Error('批注不存在')
    // A fast agent can resolve the annotation before the send promise settles.
    if (annotation.status !== 'open') return wf
    const now = new Date().toISOString()
    return this.db.upsertWorkflow({
      ...wf,
      annotations: wf.annotations.map((a) => (a.id === annotationId ? { ...a, status: 'sent' } : a)),
      updatedAt: now,
    })
  }
}
