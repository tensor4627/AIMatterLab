import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { buildPowerShellScript } from '../src/jobs/scripts.ts'

test('native Windows jobs outlive a short-lived host and record success, exit and validation failure', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aml-win 'test-"))
  // A detached PowerShell process writes its receipt just before exiting.
  // Windows can still hold its working directory briefly after the last assertion.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const userScript = join(dir, 'run.ps1')
  writeFileSync(userScript, 'Write-Output "fixture"')
  const cases = [
    { custom: true, command: '& .\\run.ps1', code: 0 },
    { command: "Start-Sleep -Milliseconds 300; Write-Output '计算完成'", code: 0 },
    { command: "if ($env:AML_TEST -ne 'it''s $literal') {exit 11}; Write-Output '计算完成'", check: 'exit 0', code: 0 },
    { command: 'exit 17', code: 17 },
    { command: "throw 'fixture-error'", code: 1 },
    { command: "Write-Output 'must-not-run'", check: 'exit 42', code: 42 },
  ]
  // Start through the normal service in a disposable host, then check its files from the parent.
  const producer = `
    import { JobService } from './src/jobs/service.ts'
    import { StateDatabase } from './src/storage/db.ts'
    const db = new StateDatabase(process.argv[1])
    db.upsertResource({ ...db.getResource('local'), toolEnvs: { mock: { toolId: 'mock', variables: { AML_TEST: "it's $literal" } } } })
    const jobs = new JobService(db, {}, () => {})
    const submitted = []
    for (const [index, item] of JSON.parse(process.argv[2]).entries()) {
      const id = 'local-' + index
      const workflow = { id, sessionId: 'fixture', title: id, workspaceRoot: process.argv[1], edges: [], nodes: [{
        id: 'test', resourceId: 'local', toolId: 'mock', label: id, command: item.command, params: [],
        inputs: [], concreteFiles: [], outputs: [], biasValidation: item.check && { required: true, command: item.check },
      }], updatedAt: new Date().toISOString() }
      db.upsertWorkflow(workflow)
      const job = item.custom
        ? await jobs.submitJob({ kind: 'custom', workDir: process.argv[1], command: item.command, sessionId: 'fixture' })
        : await jobs.submitJob({ kind: 'workflow', sessionId: 'fixture', workflowId: id })
      submitted.push([job.nodes[0].localDir, job.nodes[0].attemptId])
    }
    jobs.stop()
    db.close()
    console.log(JSON.stringify(submitted))
  `
  const submitted: [string, string][] = JSON.parse(execFileSync(process.execPath,
    ['--input-type=module', '-e', producer, dir, JSON.stringify(cases)], { encoding: 'utf8', timeout: 12000 }))
  const deadline = Date.now() + 12000
  for (const [i, [path, attemptId]] of submitted.entries()) {
    const file = join(path, '.aimlab-exit.json')
    while (!existsSync(file) && Date.now() < deadline) await sleep(50)
    const receipt = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(receipt.attemptId, attemptId)
    assert.equal(receipt.exitCode, cases[i].code)
    const log = readFileSync(join(path, 'stdout.log'), 'utf8')
    assert.doesNotMatch(log, /must-not-run/)
    if (cases[i].code === 0) assert.equal(log.trim(), cases[i].custom ? 'fixture' : '计算完成')
  }
  assert.equal(readFileSync(userScript, 'utf8'), 'Write-Output "fixture"')
  assert.throws(() => buildPowerShellScript({ attemptId: 'a', command: 'exit 0', biasValidation: { required: true } }), /biasValidation.command/)
})
