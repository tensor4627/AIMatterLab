import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { JobService } from '../src/jobs/service.ts'
import type { JobRecord, WorkflowRecord } from '../src/shared/types.ts'
import type { SshManager } from '../src/ssh/transport.ts'
import { StateDatabase } from '../src/storage/db.ts'

test('cross-resource artifacts stage on the host before downstream upload and submission', async (t) => {
  for (const downloadSucceeds of [true, false]) {
    await t.test(downloadSucceeds ? 'complete artifact' : 'failed download', async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'aml-cross-resource-'))
      const db = new StateDatabase(root)
      const now = '2026-01-01T00:00:00.000Z'
      const artifact = 'data/result.txt'
      const contents = 'synthetic upstream result\n'
      const calls: string[] = []
      let submitted: JobRecord | undefined
      const ssh = {
        getStatus: () => ({ state: 'connected' }),
        async transfer(resource: string, options: { direction: 'upload' | 'download'; localPath: string; remotePath: string }) {
          calls.push(`${resource} ${options.direction}`)
          if (options.direction === 'download') {
            assert.equal(resource, 'source')
            assert.equal(options.remotePath, `${submitted?.nodes[0].remoteDir}/${artifact}`)
            if (!downloadSucceeds) throw new Error('fixture artifact is unavailable')
            mkdirSync(dirname(options.localPath), { recursive: true })
            writeFileSync(options.localPath, contents, 'utf8')
          } else if (resource === 'target') {
            assert.equal(readFileSync(join(options.localPath, artifact), 'utf8'), contents)
          }
          return { ok: true, method: 'fixture' }
        },
        async exec(resource: string, command: string) {
          if (command.includes('===EXITS===')) {
            assert.equal(resource, 'source')
            const upstream = submitted?.nodes[0]
            assert.ok(upstream)
            const receipt = JSON.stringify({ attemptId: upstream.attemptId, exitCode: 0 })
            return { exitCode: 0, stdout: `===EXITS===\n${submitted?.id}:upstream|${receipt}\n`, stderr: '', output: '' }
          }
          calls.push(`${resource} submit`)
          return { exitCode: 0, stdout: resource === 'source' ? '{"upstream":"101"}' : '{"downstream":"102"}', stderr: '', output: '' }
        },
      }
      const jobs = new JobService(db, ssh as unknown as SshManager, () => {})
      t.after(() => { jobs.stop(); db.close(); rmSync(root, { recursive: true, force: true }) })
      for (const id of ['source', 'target']) {
        db.upsertResource({
          id, name: id, kind: 'ssh', scheduler: 'slurm', toolEnvs: {}, createdAt: now, updatedAt: now,
          ssh: { host: `${id}.invalid`, port: 22, username: 'fixture', authMode: 'key', remoteWorkspaceRoot: '~/fixture' },
        })
      }
      const workflow: WorkflowRecord = {
        id: 'cross', sessionId: 'fixture', title: 'Fixture', workspaceRoot: root, revision: 1,
        nodes: ['upstream', 'downstream'].map((id, index) => ({
          id, label: id, toolId: 'fixture', toolName: 'Fixture', command: 'true',
          resourceId: index === 0 ? 'source' : 'target', inputs: [], outputs: [],
          params: [], concreteFiles: [], status: 'ready',
        })),
        edges: [{ id: 'e', fromNodeId: 'upstream', fromPort: 'out', toNodeId: 'downstream', toPort: 'in', artifactName: artifact }],
        annotations: [], createdAt: now, updatedAt: now,
      }
      db.upsertWorkflow(workflow)
      submitted = await jobs.submitJob({ sessionId: workflow.sessionId, workflowId: workflow.id, kind: 'workflow' })
      assert.deepEqual(calls, ['source upload', 'source submit'])
      // Edits to the template cannot remove the artifact requirement of an existing job.
      db.upsertWorkflow({ ...workflow, revision: 2, edges: [] })
      await jobs.pollOnce()

      assert.deepEqual(calls, downloadSucceeds
        ? ['source upload', 'source submit', 'source download', 'target upload', 'target submit']
        : ['source upload', 'source submit', 'source download'])
      const downstream = db.getJob(submitted.id)?.nodes.find((node) => node.nodeId === 'downstream')
      assert.equal(downstream?.status, downloadSucceeds ? 'queued' : 'failed')
      if (!downloadSucceeds) assert.match(downstream?.errorSummary ?? '', /artifact is unavailable/)
      else {
        const failed = { ...submitted.nodes[1], status: 'failed' as const }
        db.upsertJob({ ...submitted, status: 'partial_failed', nodes: [submitted.nodes[0], failed] })
        await assert.rejects(jobs.controlJob(submitted.id, 'retry', failed.nodeId), /上游/)
      }
    })
  }
})
