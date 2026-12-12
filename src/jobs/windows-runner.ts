// A detached Node process stays alive after DSH exits. Its PowerShell child needs a
// console-capable process context and must not be created with DETACHED_PROCESS.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const attemptId = process.argv[2]
if (!attemptId || process.platform !== 'win32') throw new Error('Expected a Windows job attempt')
const startedAt = new Date().toISOString()
const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve('.aimlab-run.ps1')], {
  stdio: 'inherit', windowsHide: true, cwd: process.argv[3] || process.cwd(),
})
if (child.error) console.error(child.error.message)
const exitCode = child.status ?? 1
const receipt = { attemptId, exitCode, startedAt, finishedAt: new Date().toISOString() }
const temporary = '.aimlab-exit-' + randomUUID() + '.tmp'
writeFileSync(temporary, JSON.stringify(receipt), { flag: 'wx' })
renameSync(temporary, '.aimlab-exit.json')
process.exitCode = exitCode
