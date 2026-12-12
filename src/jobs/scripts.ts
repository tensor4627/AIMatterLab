import { normalizeSlurmOptions } from '../shared/slurm.ts'
import type { JobNodeState, JobNodeStatus, ResourceRecord, SchedulerKind, SlurmOptions, WorkflowNode } from '../shared/types.ts'
import { remotePathQuote, shellQuote } from '../ssh/transport.ts'

export function resolveSchedulerDefaults(
  resource: ResourceRecord,
  overrides: SlurmOptions = {},
): ResourceRecord['schedulerDefaults'] {
  const { qos, slurmOptions, ...defaults } = resource.schedulerDefaults ?? {}
  if (resource.kind !== 'ssh' || resource.scheduler !== 'slurm') return defaults
  const saved = normalizeSlurmOptions({ qos, slurmOptions }, { defaults: true })
  return {
    ...defaults,
    qos: overrides.qos ?? saved.qos,
    slurmOptions: { ...saved.slurmOptions, ...overrides.slurmOptions },
  }
}

interface RunScript {
  readonly attemptId: string
  readonly command: string
  readonly envActivate?: string
  readonly variables?: Readonly<Record<string, string>>
  readonly preCommands?: readonly string[]
  readonly biasValidation?: WorkflowNode['biasValidation']
}

function envLines(opts: RunScript, powershell = false): string[] {
  return Object.entries(opts.variables ?? {}).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) {
      throw new Error('工具环境变量无效 ' + key)
    }
    return powershell ? `$env:${key} = '${value.replaceAll("'", "''")}'` : `export ${key}=${shellQuote(value)}`
  })
}

function biasCheck(validation: RunScript['biasValidation']): string | undefined {
  if (!validation?.required) return
  const check = validation.command?.trim()
  if (!check) throw new Error('请在 biasValidation.command 中提供目标环境实际加载偏置产物的验证命令。')
  return check
}

export function buildRunWrapperScript(opts: RunScript): string {
  const gateCmd = biasCheck(opts.biasValidation)
  const lines = [
    '#!/usr/bin/env bash',
    'set -o pipefail',
    'AIMLAB_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    'aimlab_write_exit() {',
    '  local code=$?',
    '  local finished_at',
    '  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    `  printf '{"attemptId":"%s","exitCode":%d,"startedAt":"%s","finishedAt":"%s"}\\n' ${shellQuote(opts.attemptId)} "$code" "$AIMLAB_STARTED_AT" "$finished_at" > .aimlab-exit.json`,
    '}',
    'trap aimlab_write_exit EXIT',
    ...envLines(opts),
  ]
  if (opts.envActivate?.trim()) {
    lines.push(opts.envActivate.trim(), 'if [ "$?" -ne 0 ]; then exit 40; fi')
  }
  for (const pre of opts.preCommands ?? []) {
    if (pre.trim()) lines.push(pre.trim())
  }
  if (gateCmd) {
    lines.push(
      opts.biasValidation?.explicitAoti ? '# Validate AOTI, no fallback allowed' : '# Validate bias',
      '(', 'set -e', gateCmd, ')', 'validation_status=$?', 'if [ "$validation_status" -ne 0 ]; then exit "$validation_status"; fi',
    )
  }
  lines.push(opts.command)
  return lines.join('\n') + '\n'
}

export function buildPowerShellScript(opts: RunScript): { main: string; check?: string } {
  const check = biasCheck(opts.biasValidation)
  const lines = ["$ErrorActionPreference = 'Stop'", "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)", ...envLines(opts, true)]
  // A validator may end with 'exit 0'. Run it in its own script scope so the main command still executes.
  const verify = 'if ($LASTEXITCODE) { exit $LASTEXITCODE }'
  for (const step of [opts.envActivate?.trim(), check && '& "$PSScriptRoot\\.aimlab-check.ps1"', opts.command]) {
    if (step) lines.push('$global:LASTEXITCODE = 0', step, '$ok = $?', verify, 'if (-not $ok) { exit 1 }')
  }
  return { main: '\uFEFF' + lines.join('\n') + '\n', check: check && '\uFEFF' + check + '\n' + verify + '\n' }
}

interface SchedulerHeader {
  readonly attemptId: string
  readonly workDir: string
  readonly defaults?: ResourceRecord['schedulerDefaults']
}

export function buildSlurmHeader(opts: SchedulerHeader & { readonly jobName: string }): string {
  const d = opts.defaults
  // The submission command enters the run directory before invoking Slurm.
  const workDir = /^\/[a-zA-Z0-9_./-]+$/.test(opts.workDir) ? opts.workDir : '.'
  const lines = [
    '#!/usr/bin/env bash',
    `#SBATCH --job-name=${opts.jobName}`,
    `#SBATCH --comment=aimlab:${opts.attemptId}`,
    `#SBATCH --chdir=${workDir}`,
    `#SBATCH --output=${workDir}/stdout.log`,
    `#SBATCH --error=${workDir}/stderr.log`,
  ]
  const { qos, slurmOptions } = normalizeSlurmOptions({
    qos: d?.qos,
    slurmOptions: {
      ...(d?.partition && { partition: d.partition }),
      ...(d?.account && { account: d.account }),
      ...(d?.walltime && { time: d.walltime }),
      ...(d?.cpus && { 'cpus-per-task': String(d.cpus) }),
      ...(d?.gpus && { gres: `gpu:${d.gpus}` }),
      ...d?.slurmOptions,
    },
  })
  if (qos) lines.push(`#SBATCH --qos=${qos}`)
  for (const [name, value] of Object.entries(slurmOptions ?? {})) {
    lines.push(value === true ? `#SBATCH --${name}` : `#SBATCH --${name}=${value}`)
  }
  return lines.join('\n') + '\n'
}

export function buildLsfHeader(opts: SchedulerHeader): string {
  const d = opts.defaults
  const workDir = /^\/[a-zA-Z0-9_./-]+$/.test(opts.workDir) ? opts.workDir : '.'
  const lines = [
    '#!/usr/bin/env bash',
    `#BSUB -J aimlab_${opts.attemptId}`,
    `#BSUB -cwd ${workDir}`,
    `#BSUB -o ${workDir}/stdout.log`,
    `#BSUB -e ${workDir}/stderr.log`,
  ]
  for (const value of [d?.queue, d?.walltime, d?.cpus, d?.gpus]) {
    if (value && /[\s\0]/.test(String(value))) throw new Error('LSF 调度参数不能包含空白或换行。')
  }
  if (d?.queue) lines.push(`#BSUB -q ${d.queue}`)
  if (d?.walltime) lines.push(`#BSUB -W ${d.walltime}`)
  if (d?.cpus) lines.push(`#BSUB -n ${d.cpus}`)
  if (d?.gpus) lines.push(`#BSUB -gpu "num=${d.gpus}"`)
  return lines.join('\n') + '\n'
}

export interface DagSubmitEntry {
  readonly nodeId: string
  readonly workDir: string
  readonly scriptName: string
  readonly parentNodeIds: readonly string[]
}

function printSubmissionReceipt(entries: readonly DagSubmitEntry[], getId: (index: number) => string): string[] {
  return [
    "printf '%s' '{'",
    ...entries.map((entry, index) =>
      `printf '%s"%s"' ${shellQuote(`${index > 0 ? ',' : ''}${JSON.stringify(entry.nodeId)}:`)} "${getId(index)}"`,
    ),
    "printf '%s\\n' '}'",
  ]
}

export function buildBatchedDagSubmitCommand(
  scheduler: SchedulerKind,
  entries: readonly DagSubmitEntry[],
): string {
  if (scheduler === 'slurm' || scheduler === 'lsf') {
    const idxByNode = new Map(entries.map((e, i) => [e.nodeId, i]))
    const lines = ['set -e']
    entries.forEach((entry, i) => {
      const parentIndices = entry.parentNodeIds
        .map((pid) => idxByNode.get(pid))
        .filter((v): v is number => v !== undefined)
      const workDir = remotePathQuote(entry.workDir)
      const script = shellQuote(entry.scriptName)
      if (scheduler === 'slurm') {
        const ids = parentIndices.map((idx) => `$JID_${idx}`).join(':')
        const depFlag = ids ? `--dependency=afterok:${ids}` : ''
        lines.push(
          `OUT_${i}=$(cd ${workDir} && sbatch --parsable ${depFlag} ${script})`,
          `JID_${i}=\${OUT_${i}%%;*}`,
        )
      } else {
        const depExpr = parentIndices.map((idx) => `done($JID_${idx})`).join(' && ')
        const depFlag = depExpr ? `-w "${depExpr}"` : ''
        lines.push(
          `OUT_${i}=$(cd ${workDir} && bsub ${depFlag} < ${script})`,
          `JID_${i}=$(printf '%s' "$OUT_${i}" | sed -n 's/.*Job <\\([0-9]*\\)>.*/\\1/p')`,
        )
      }
      lines.push(`case "$JID_${i}" in ''|0*|*[!0-9]*) printf '%s\\n' 'Invalid job receipt' >&2; exit 1;; esac`)
    })
    lines.push(...printSubmissionReceipt(entries, (index) => `$JID_${index}`))
    return lines.join('\n')
  }

  // direct SSH: single sequential detached runner
  const lines = [
    'set -e',
    'nohup bash -c ' + shellQuote(
      entries.map((e) => `(cd ${remotePathQuote(e.workDir)} && bash ${shellQuote(e.scriptName)} > stdout.log 2> stderr.log)`).join(' && '),
    ) + ' >/dev/null 2>&1 &',
    'PID=$!',
  ]
  lines.push(...printSubmissionReceipt(entries, () => '$PID'))
  return lines.join('\n')
}

export function buildBatchedPollCommand(
  scheduler: SchedulerKind,
  nodes: ReadonlyArray<{ readonly nodeId: string; readonly schedulerJobId?: string; readonly workDir: string }>,
): string {
  const ids = [...new Set(nodes.map((n) => n.schedulerJobId).filter((v): v is string => Boolean(v && /^[1-9]\d*$/.test(v))))]
  const parts: string[] = ['POLL_ERROR=0']

  if (scheduler === 'slurm' && ids.length > 0) {
    const joined = ids.join(',')
    parts.push(
      'echo "===SQUEUE==="',
      `QUEUE_ROWS=$(squeue -h -j ${joined} -o "%i|%T" 2>/dev/null) || QUEUE_ROWS=''`,
      'printf "%s\\n" "$QUEUE_ROWS"',
      'echo "===SACCT==="',
      `MISSING_IDS=$(printf '%s\\n' "$QUEUE_ROWS" | awk -F'|' -v ids=${shellQuote(joined)} '{seen[$1]=1} END {n=split(ids, jobs, ","); for (i=1; i<=n; i++) if (!seen[jobs[i]]) {printf "%s%s", sep, jobs[i]; sep=","}}')`,
      'if [ -n "$MISSING_IDS" ]; then sacct -n -P -X -j "$MISSING_IDS" -o JobID,State,ExitCode 2>/dev/null || POLL_ERROR=1; fi',
    )
  } else if (scheduler === 'lsf' && ids.length > 0) {
    parts.push(
      'echo "===BJOBS==="',
      `bjobs -noheader -o "jobid stat exit_code" ${ids.join(' ')} 2>/dev/null || POLL_ERROR=1`,
    )
  } else if (scheduler === 'direct' && ids.length > 0) {
    parts.push(
      'echo "===PIDS==="',
      ...ids.map((pid) => `if kill -0 ${pid} 2>/dev/null; then echo "${pid}|RUNNING"; else echo "${pid}|GONE"; fi`),
    )
  }

  parts.push('echo "===EXITS==="')
  for (const n of nodes) {
    const exitPath = remotePathQuote(n.workDir + '/.aimlab-exit.json')
    parts.push(
      `if [ -f ${exitPath} ]; then printf "%s|" ${shellQuote(n.nodeId)}; tr -d '\\r\\n' < ${exitPath}; printf '\\n'; fi`,
    )
  }
  parts.push('if [ "$POLL_ERROR" = 1 ]; then echo "===DEGRADED==="; fi')
  return parts.join('\n')
}

export function mapSlurmState(rawState: string): JobNodeStatus {
  const s = rawState.trim().toUpperCase().split(/[+\s]/)[0]
  if (s === 'PENDING' || s === 'CONFIGURING' || s === 'RESIZING') return 'queued'
  if (s === 'RUNNING' || s === 'COMPLETING') return 'running'
  if (s === 'COMPLETED') return 'completed'
  if (s === 'CANCELLED' || s === 'PREEMPTED') return 'cancelled'
  if (
    s === 'FAILED' ||
    s === 'TIMEOUT' ||
    s === 'OUT_OF_MEMORY' ||
    s === 'NODE_FAIL' ||
    s === 'BOOT_FAIL' ||
    s === 'DEADLINE'
  ) {
    return 'failed'
  }
  return 'unknown'
}

export function mapLsfState(rawState: string): JobNodeStatus {
  const s = rawState.trim().toUpperCase()
  if (s === 'PEND' || s === 'WAIT' || s === 'PROV') return 'queued'
  if (s === 'RUN') return 'running'
  if (s === 'DONE') return 'completed'
  if (s === 'EXIT' || s === 'ZOMBI') return 'failed'
  return 'unknown'
}

export interface ParsedPollNodeUpdate {
  readonly status?: JobNodeStatus
  readonly exitCode?: number | null
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly errorSummary?: string
}

export function parseExitReceipt(output: string, attemptId: string): {
  exitCode: number
  startedAt?: string
  finishedAt?: string
} | undefined {
  try {
    const parsed = JSON.parse(output.replace(/^\uFEFF/, '')) as {
      attemptId?: string
      exitCode: number
      startedAt?: string
      finishedAt?: string
    }
    if (parsed.attemptId === attemptId && Number.isInteger(parsed.exitCode)) return parsed
  } catch {
    // A missing or partial exit receipt cannot establish a terminal state.
  }
}

export function parseExitUpdate(output: string, attemptId: string) {
  const receipt = parseExitReceipt(output, attemptId)
  if (!receipt) return undefined
  return {
    status: receipt.exitCode === 0 ? 'completed' : 'failed',
    exitCode: receipt.exitCode,
    startedAt: receipt.startedAt,
    finishedAt: receipt.finishedAt,
    errorSummary: receipt.exitCode === 0 ? undefined : `Exited with code ${receipt.exitCode}`,
  } as const
}

export function parseBatchedPollOutput(
  scheduler: SchedulerKind,
  output: string,
  nodes: readonly JobNodeState[],
): Map<string, ParsedPollNodeUpdate> {
  const sections: Record<string, string[]> = {}
  let current = ''
  for (const line of output.split(/\r?\n/)) {
    const m = /^===([A-Z]+)===$/.exec(line.trim())
    if (m) {
      current = m[1]
      sections[current] ??= []
    } else if (current && line.trim()) {
      sections[current].push(line.trim())
    }
  }

  const exitByNode = new Map<string, string>()
  for (const line of sections.EXITS ?? []) {
    const sep = line.indexOf('|')
    if (sep <= 0) continue
    const nodeId = line.slice(0, sep)
    exitByNode.set(nodeId, line.slice(sep + 1))
  }

  const squeueById = new Map<string, JobNodeStatus>()
  for (const line of sections.SQUEUE ?? []) {
    const [id, st] = line.split('|')
    if (id && st) squeueById.set(id.trim(), mapSlurmState(st))
  }

  const sacctById = new Map<string, { status: JobNodeStatus; exitCode?: number }>()
  for (const line of sections.SACCT ?? []) {
    const [id, st, codeRaw] = line.split('|')
    if (id && st) {
      const code = codeRaw ? Number(codeRaw.split(':')[0]) : undefined
      sacctById.set(id.trim(), {
        status: mapSlurmState(st),
        exitCode: Number.isFinite(code) ? code : undefined,
      })
    }
  }

  const bjobsById = new Map<string, { status: JobNodeStatus; exitCode?: number }>()
  for (const line of sections.BJOBS ?? []) {
    const parts = line.split(/\s+/)
    if (parts.length >= 2) {
      const code = parts[2] && parts[2] !== '-' ? Number(parts[2]) : undefined
      bjobsById.set(parts[0], {
        status: mapLsfState(parts[1]),
        exitCode: Number.isFinite(code) ? code : undefined,
      })
    }
  }

  const pidAlive = new Map<string, boolean>()
  for (const line of sections.PIDS ?? []) {
    const [pid, st] = line.split('|')
    if (pid) pidAlive.set(pid.trim(), st === 'RUNNING')
  }

  const updates = new Map<string, ParsedPollNodeUpdate>()
  for (const node of nodes) {
    const exitInfo = parseExitUpdate(exitByNode.get(node.nodeId) ?? '', node.attemptId)
    if (exitInfo) {
      updates.set(node.nodeId, exitInfo)
      continue
    }

    const jid = node.schedulerJobId
    if (!jid) continue

    if (scheduler === 'slurm') {
      const sq = squeueById.get(jid)
      if (sq) {
        updates.set(node.nodeId, { status: sq })
      } else {
        const sa = sacctById.get(jid)
        if (sa) {
          updates.set(node.nodeId, {
            status: sa.status,
            exitCode: sa.exitCode ?? null,
            errorSummary: sa.status === 'failed' ? `Slurm reported ${sa.status}` : undefined,
          })
        }
      }
    } else if (scheduler === 'lsf') {
      const bj = bjobsById.get(jid)
      if (bj) {
        updates.set(node.nodeId, {
          status: bj.status,
          exitCode: bj.exitCode ?? null,
          errorSummary: bj.status === 'failed' ? `LSF reported EXIT (${bj.exitCode ?? '?'})` : undefined,
        })
      }
    } else if (scheduler === 'direct') {
      const alive = pidAlive.get(jid)
      if (alive === true) {
        updates.set(node.nodeId, { status: 'running' })
      } else if (alive === false && (node.status === 'running' || node.status === 'queued')) {
        updates.set(node.nodeId, {
          status: 'unknown',
          errorSummary: 'Process exited without .aimlab-exit.json receipt; verify output manually',
        })
      }
    }
  }

  return updates
}

export interface ReconcileMatch {
  readonly schedulerJobId?: string
  readonly status?: JobNodeStatus
  readonly exitCode?: number | null
  readonly startedAt?: string
  readonly finishedAt?: string
}

export function parseReconcileOutput(
  scheduler: SchedulerKind,
  output: string,
  attemptId: string,
): ReconcileMatch {
  const result: {
    schedulerJobId?: string
    status?: JobNodeStatus
    exitCode?: number | null
    startedAt?: string
    finishedAt?: string
  } = {}

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('{')) {
      const parsed = parseExitUpdate(line, attemptId)
      if (parsed) {
        result.status = parsed.status
        result.exitCode = parsed.exitCode
        result.startedAt = parsed.startedAt
        result.finishedAt = parsed.finishedAt
      }
      continue
    }

    if (scheduler === 'slurm' && line.includes('|') && line.includes(attemptId)) {
      const parts = line.split('|')
      const jid = parts[0]?.trim()
      const st = parts[1]?.trim()
      const tag = (parts[2]?.includes(':') && parts[2]?.match(/^\d+:/) ? parts[3] : parts[2])?.trim()
      if (tag !== `aimlab:${attemptId}` || !/^[1-9]\d*$/.test(jid)) continue
      if (result.schedulerJobId && result.schedulerJobId !== jid) return {}
      result.schedulerJobId = jid
      if (st && !result.status) result.status = mapSlurmState(st)
      if (parts.length >= 4 && parts[2]?.includes(':')) {
        const code = Number(parts[2].split(':')[0])
        if (Number.isFinite(code) && result.exitCode === undefined) result.exitCode = code
      }
      continue
    }

    if (scheduler === 'lsf') {
      const parts = line.split(/\s+/)
      if (parts.length >= 2 && /^[1-9]\d*$/.test(parts[0])) {
        if (result.schedulerJobId && result.schedulerJobId !== parts[0]) return {}
        result.schedulerJobId = parts[0]
        if (!result.status) result.status = mapLsfState(parts[1])
      }
    }
  }

  return result
}

export function buildStopJobCommand(
  scheduler: SchedulerKind,
  target: {
    readonly schedulerJobIds: readonly string[]
    readonly attemptIds: readonly string[]
    readonly unconfirmedAttemptIds?: readonly string[]
  },
): string {
  const ids = [...new Set(target.schedulerJobIds.map((s) => s.trim()).filter((s) => /^[1-9]\d*$/.test(s)))]
  const attempts = [...new Set(target.attemptIds.map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_.-]+$/.test(s)))]
  const unconfirmed = target.unconfirmedAttemptIds ?? []
  const lines = ['set -e']

  if (scheduler === 'direct') {
    for (const pid of ids) {
      lines.push(
        `kill -TERM -${pid} ${pid} 2>/dev/null || true; sleep 0.3; kill -KILL -${pid} ${pid} 2>/dev/null || true`,
        `if kill -0 -${pid} 2>/dev/null || kill -0 ${pid} 2>/dev/null; then printf '%s\\n' 'AIMLAB_STOP_PENDING'; exit 1; fi`,
      )
    }
    if (unconfirmed.length) lines.push("printf '%s\\n' 'AIMLAB_STOP_UNCONFIRMED'; exit 1")
  } else {
    const stopCommand = scheduler === 'slurm' ? 'scancel' : 'bkill'
    const prefix = scheduler === 'slurm' ? 'aimlab:' : 'aimlab_'
    const patterns = attempts.flatMap((attempt) => [prefix + attempt, prefix + attempt + '-*']).join('|')
    lines.push(
      scheduler === 'slurm'
        ? 'scan_jobs() { squeue -h -u "$(id -un)" -o "%i|%k"; }'
        : `scan_jobs() { if rows=$(LC_ALL=C bjobs -noheader -o "jobid job_name" 2>&1); then printf '%s\\n' "$rows" | awk 'NF>=2 {print $1 "|" $2}'; else case "$rows" in *"No unfinished job found"*) return 0;; *) printf '%s\\n' "$rows" >&2; return 1;; esac; fi; }`,
      'ROWS=$(scan_jobs)',
    )
    if (ids.length) lines.push(`${stopCommand} ${ids.join(' ')} 2>/dev/null || true`)
    if (patterns) {
      lines.push(
        `EXTRA_IDS=$(printf '%s\\n' "$ROWS" | while IFS='|' read -r jid tag; do case "$jid" in ''|*[!0-9]*) continue;; esac; case "$tag" in ${patterns}) printf '%s ' "$jid";; esac; done)`,
        `if [ -n "$EXTRA_IDS" ]; then ${stopCommand} $EXTRA_IDS 2>/dev/null || true; fi`,
      )
    }
    lines.push(
      'AFTER=$(scan_jobs)',
      'STOP_PENDING=0',
    )
    if (ids.length) lines.push(`if printf '%s\\n' "$AFTER" | cut -d'|' -f1 | grep -Eq '^${ids.length > 1 ? '(' + ids.join('|') + ')' : ids[0]}$'; then STOP_PENDING=1; fi`)
    if (patterns) {
      lines.push(
        `EXTRA_AFTER=$(printf '%s\\n' "$AFTER" | while IFS='|' read -r jid tag; do case "$tag" in ${patterns}) printf '%s ' "$jid";; esac; done)`,
        'if [ -n "$EXTRA_AFTER" ]; then STOP_PENDING=1; fi',
      )
    }
    for (const attempt of unconfirmed) {
      if (!attempts.includes(attempt)) {
        lines.push('STOP_PENDING=1')
        continue
      }
      lines.push(
        `if printf '%s\\n' "$ROWS" | while IFS='|' read -r jid tag; do case "$tag" in ${prefix}${attempt}) printf '1';; esac; done | grep -q 1; then printf '%s\\n' ${shellQuote('AIMLAB_STOP_OBSERVED ' + attempt)}; else STOP_PENDING=1; fi`,
      )
    }
    lines.push('if [ "$STOP_PENDING" -ne 0 ]; then printf "%s\\n" "AIMLAB_STOP_PENDING"; exit 1; fi')
  }
  lines.push('echo "AIMLAB_STOP_OK"')
  return lines.join('\n')
}
