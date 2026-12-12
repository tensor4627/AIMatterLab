import type { ClusterProbeResult, ResourceRecord, SchedulerKind } from '../shared/types.ts'
import { shellQuote } from './paths.ts'

export interface ProbeOptions {
  readonly scope?: 'basic' | 'full'
  readonly executables?: readonly string[]
}

export interface ProbeSnapshot {
  readonly resource: ResourceRecord
  readonly probe: ClusterProbeResult
}

type Execute = (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>

const cachedEnvironment = '本次只刷新了调度器和队列，软件环境和 GPU 仍显示上次记录。'
const commandName = /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/

export function probeExecutables(resource: ResourceRecord, names: readonly string[] = []): string[] {
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || !commandName.test(name))) {
    throw new Error('探测只接受可执行文件名，不支持路径、命令或参数。')
  }
  const bound = Object.values(resource.toolEnvs).map((tool) => tool.executable?.split(/[\\/]/).pop() || '')
  return [...new Set(['gpumd', 'nep', 'lmp', 'lmp_mpi', 'vasp_std', 'python3', 'mpirun', 'conda', 'mamba',
    ...bound.filter((name) => commandName.test(name)), ...names])]
}

function parseQueues(scheduler: SchedulerKind, raw: string): string[] {
  const names = new Set<string>()
  for (const line of raw.split(/\r?\n/)) {
    // The Windows relay merges stderr. Keep site warnings in queuesRaw, outside the partition list.
    if (scheduler === 'slurm' && !line.includes('|')) continue
    const name = scheduler === 'slurm' ? line.split('|')[0].trim().replace(/\*+$/, '') : line.trim().split(/\s+/)[0]
    if (name && (scheduler !== 'lsf' || name.toUpperCase() !== 'QUEUE_NAME')) names.add(name)
  }
  return [...names]
}

export function parseClusterProbeOutput(stdout: string): ClusterProbeResult {
  const sections = new Map<string, string>()
  const parts = stdout.split(/^===([A-Z]+)===\r?$/m)
  for (let i = 1; i < parts.length; i += 2) sections.set(parts[i], parts[i + 1].trim())
  const scheduler = sections.get('SCHED')?.toLowerCase()
  if (scheduler !== 'slurm' && scheduler !== 'lsf' && scheduler !== 'direct') throw new Error('未收到有效的调度器类型')
  const queuesRaw = sections.get('QUEUES') || ''
  return {
    probedAt: new Date().toISOString(),
    hostname: sections.get('HOST'),
    scheduler,
    queues: parseQueues(scheduler, queuesRaw),
    queuesRaw,
    gpuSummary: sections.get('GPU'),
    envSummary: sections.get('ENV'),
  }
}

// A process may exit early or produce partial output even when the channel stays open.
async function stage(exec: Execute, windows: boolean, name: string, command: string): Promise<string> {
  const start = '===' + name + '==='
  const script = windows
    ? `Write-Output '${start}'\n${command}\nWrite-Output '===END==='`
    : `echo '${start}'\n${command}\nstatus=$?; [ "$status" -eq 0 ] || exit "$status"\nprintf '\\n===END===\\n'`
  try {
    const out = await exec(script)
    const text = out.stdout.replaceAll('\r\n', '\n').trim()
    const index = text.indexOf(start + '\n')
    if (out.exitCode !== 0 || index < 0 || !text.endsWith('\n===END===')) {
      const detail = (out.stderr || text).trim().slice(-500)
      if (/exec request failed|username\/server\/account/i.test(detail)) {
        throw new Error('堡垒机拒绝远程命令。请使用堡垒机菜单模式选定资产后转交连接，或用账号/资产IP/目标账号直连。')
      }
      throw new Error(`退出码 ${out.exitCode}，未收到完整结果 ${detail}`)
    }
    return text.slice(index + start.length, -'===END==='.length).trim()
  } catch (error) {
    throw new Error(`${start} ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function probeBasic(resource: ResourceRecord, exec: Execute): Promise<ClusterProbeResult> {
  const windows = resource.kind === 'local' && process.platform === 'win32'
  const host = await stage(exec, windows, 'HOST', windows
    ? '$env:COMPUTERNAME\nWrite-Output "===SCHED==="\nWrite-Output "direct"'
    : `hostname 2>/dev/null || uname -n
echo "===SCHED==="
if command -v sbatch >/dev/null 2>&1; then echo slurm
elif command -v bsub >/dev/null 2>&1; then echo lsf
else echo direct; fi`)
  const base = parseClusterProbeOutput('===HOST===\n' + host)
  const old = resource.clusterProbe
  const warnings: string[] = []
  let queuesRaw = ''
  if (base.scheduler !== 'direct') {
    const command = base.scheduler === 'slurm' ? 'sinfo -h -o "%P|%a|%D|%G|%l"' : 'bqueues -w'
    try {
      queuesRaw = await stage(exec, windows, 'QUEUES', command)
    } catch (error) {
      if (old?.scheduler === base.scheduler) queuesRaw = old.queuesRaw
      warnings.push(`${command.split(' ')[0]} ${(error as Error).message}${queuesRaw ? '，显示上次队列记录' : ''}`)
    }
  }
  if (old?.envSummary || old?.gpuSummary) warnings.push(cachedEnvironment)
  return {
    ...base, scope: 'basic', queuesRaw, queues: parseQueues(base.scheduler, queuesRaw), warnings,
    gpuSummary: old?.gpuSummary, envSummary: old?.envSummary,
    executables: old?.executables, modules: old?.modules, condaEnvs: old?.condaEnvs,
  }
}

export async function probeEnvironment(
  resource: ResourceRecord, base: ClusterProbeResult, names: readonly string[], exec: Execute,
): Promise<ClusterProbeResult> {
  const windows = resource.kind === 'local' && process.platform === 'win32'
  const previous = resource.clusterProbe
  const warnings = (base.warnings ?? []).filter((message) => message !== cachedEnvironment)
  const optional = async (name: string, label: string, command: string, old?: string) => {
    try {
      return await stage(exec, windows, name, command) || undefined
    } catch (error) {
      warnings.push(`${label} ${(error as Error).message}${old ? '，显示上次记录' : ''}`)
      return old
    }
  }
  const gpuSummary = await optional('GPU', 'nvidia-smi', windows
    ? 'if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { nvidia-smi -L; if ($LASTEXITCODE) { exit $LASTEXITCODE } }'
    : 'if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi -L; fi', previous?.gpuSummary)
  const executables = await optional('ENV', 'PATH', windows
    ? `Get-Command -Name ${names.map(shellQuote).join(',')} -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Source }`
    : `for name in ${names.map(shellQuote).join(' ')}; do command -v "$name" 2>/dev/null || true; done`, previous?.executables)
  const modules = windows ? undefined : await optional('MODULES', 'module -t avail',
    'if command -v module >/dev/null 2>&1; then module -t avail 2>&1; fi', previous?.modules)
  const condaEnvs = await optional('CONDA', 'conda env list', windows
    ? 'if (Get-Command conda -ErrorAction SilentlyContinue) { conda env list; if ($LASTEXITCODE) { exit $LASTEXITCODE } }'
    : 'if command -v conda >/dev/null 2>&1; then conda env list; fi', previous?.condaEnvs)
  const envSummary = [executables, modules, condaEnvs].filter(Boolean).join('\n') || undefined
  return { ...base, scope: 'full', warnings, gpuSummary, executables, modules, condaEnvs, envSummary }
}
