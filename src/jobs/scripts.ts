import type { JobNodeState, JobStatus, PluginSettings, ResourceRecord, SchedulerKind } from '../shared/types.ts'
import { remotePathQuote, shellQuote } from '../ssh/transport.ts'

export function resolveSchedulerDefaults(
  resource: ResourceRecord,
  _settings?: PluginSettings,
): ResourceRecord['schedulerDefaults'] {
  return {
    partition: resource.schedulerDefaults?.partition,
    queue: resource.schedulerDefaults?.queue,
    account: resource.schedulerDefaults?.account,
    walltime: resource.schedulerDefaults?.walltime,
    gpus: resource.schedulerDefaults?.gpus,
    cpus: resource.schedulerDefaults?.cpus,
  }
}

export function buildRunWrapperScript(opts: {
  readonly attemptId: string
  readonly command: string
  readonly envActivate?: string
  readonly preCommands?: readonly string[]
  readonly biasValidation?: { readonly required: boolean; readonly explicitAoti?: boolean }
}): string {
  const gateCmd = opts.biasValidation?.required
    ? opts.biasValidation.explicitAoti
      ? 'echo "[AIMatterLab] Verifying explicit AOTI bias artifact in target env (no fallback allowed)..."; python3 -c "import os,glob; files=glob.glob(\\"*.pt\\")+glob.glob(\\"*.so\\"); assert files, \\"Missing serialized bias/AOTI artifact\\"" || exit 42'
      : 'echo "[AIMatterLab] Verifying serialized bias artifact in target env..."; python3 -c "import glob; files=glob.glob(\\"*.pt\\")+glob.glob(\\"*.pth\\")+glob.glob(\\"*.so\\"); assert files, \\"Missing serialized bias artifact\\"" || exit 41'
    : ''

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
  ]
  if (opts.envActivate?.trim()) {
    lines.push(opts.envActivate.trim())
  }
  for (const pre of opts.preCommands ?? []) {
    if (pre.trim()) lines.push(pre.trim())
  }
  if (gateCmd) {
    lines.push(gateCmd)
  }
  lines.push(opts.command)
  return lines.join('\n') + '\n'
}

export function buildSlurmHeader(opts: {
  readonly jobName: string
  readonly attemptId: string
  readonly workDir: string
  readonly defaults?: ResourceRecord['schedulerDefaults']
}): string {
  const d = opts.defaults
  // The submit command has already entered the run directory. Scheduler
  // directives do not expand a home-relative path such as ~/aimatterlab.
  const workDir = opts.workDir.startsWith('/') ? opts.workDir : '.'
  const lines = [
    '#!/usr/bin/env bash',
    `#SBATCH --job-name=${opts.jobName}`,
    `#SBATCH --comment=aimlab:${opts.attemptId}`,
    `#SBATCH --chdir=${workDir}`,
    `#SBATCH --output=${workDir}/stdout.log`,
    `#SBATCH --error=${workDir}/stderr.log`,
  ]
  if (d?.partition) lines.push(`#SBATCH --partition=${d.partition}`)
  if (d?.account) lines.push(`#SBATCH --account=${d.account}`)
  if (d?.walltime) lines.push(`#SBATCH --time=${d.walltime}`)
  if (d?.cpus) lines.push(`#SBATCH --cpus-per-task=${d.cpus}`)
  if (d?.gpus) lines.push(`#SBATCH --gres=gpu:${d.gpus}`)
  return lines.join('\n') + '\n'
}

export function buildLsfHeader(opts: {
  readonly attemptId: string
  readonly workDir: string
  readonly defaults?: ResourceRecord['schedulerDefaults']
}): string {
  const d = opts.defaults
  const workDir = opts.workDir.startsWith('/') ? opts.workDir : '.'
  const lines = [
    '#!/usr/bin/env bash',
    `#BSUB -J aimlab_${opts.attemptId}`,
    `#BSUB -cwd ${workDir}`,
    `#BSUB -o ${workDir}/stdout.log`,
    `#BSUB -e ${workDir}/stderr.log`,
  ]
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

export function buildBatchedDagSubmitCommand(
  scheduler: SchedulerKind,
  entries: readonly DagSubmitEntry[],
): string {
  if (scheduler === 'slurm') {
    const idxByNode = new Map(entries.map((e, i) => [e.nodeId, i]))
    const lines = ['set -e']
    entries.forEach((entry, i) => {
      const parentIndices = entry.parentNodeIds
        .map((pid) => idxByNode.get(pid))
        .filter((v): v is number => v !== undefined)
      const depFlag = parentIndices.length > 0
        ? `--dependency=afterok:${parentIndices.map((idx) => `$JID_${idx}`).join(':')}`
        : ''
      lines.push(
        // Capture sbatch before parsing so a successful parser cannot mask a
        // failed submission and let downstream jobs run without a dependency.
        `OUT_${i}=$(cd ${remotePathQuote(entry.workDir)} && sbatch --parsable ${depFlag} ${shellQuote(entry.scriptName)})`,
        `JID_${i}=\${OUT_${i}%%;*}`,
        `case "$JID_${i}" in ''|*[!0-9]*) printf '%s\\n' 'Invalid Slurm job receipt' >&2; exit 1;; esac`,
      )
    })
    const pairs = entries.map((e, i) => `"${e.nodeId}":"'"$JID_${i}"'"`).join(',')
    lines.push(`printf '{${pairs}}\\n'`)
    return lines.join('\n')
  }

  if (scheduler === 'lsf') {
    const idxByNode = new Map(entries.map((e, i) => [e.nodeId, i]))
    const lines = ['set -e']
    entries.forEach((entry, i) => {
      const parentIndices = entry.parentNodeIds
        .map((pid) => idxByNode.get(pid))
        .filter((v): v is number => v !== undefined)
      const depExpr = parentIndices.map((idx) => `done($JID_${idx})`).join(' && ')
      const depFlag = depExpr ? `-w "${depExpr}"` : ''
      lines.push(
        `OUT_${i}=$(cd ${remotePathQuote(entry.workDir)} && bsub ${depFlag} < ${shellQuote(entry.scriptName)})`,
        `JID_${i}=$(printf '%s' "$OUT_${i}" | sed -n 's/.*Job <\\([0-9]*\\)>.*/\\1/p')`,
        `test -n "$JID_${i}"`,
      )
    })
    const pairs = entries.map((e, i) => `"${e.nodeId}":"'"$JID_${i}"'"`).join(',')
    lines.push(`printf '{${pairs}}\\n'`)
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
  const pairs = entries.map((e) => `"${e.nodeId}":"$PID"`).join(',')
  lines.push(`printf '{${pairs}}\\n'`)
  return lines.join('\n')
}

export function buildBatchedPollCommand(
  scheduler: SchedulerKind,
  nodes: ReadonlyArray<{ readonly nodeId: string; readonly schedulerJobId?: string; readonly workDir: string }>,
): string {
  const ids = nodes.map((n) => n.schedulerJobId).filter((v): v is string => Boolean(v && /^\d+$/.test(v)))
  const parts: string[] = []

  if (scheduler === 'slurm' && ids.length > 0) {
    const joined = ids.join(',')
    parts.push(
      'echo "===SQUEUE==="',
      `squeue -h -j ${joined} -o "%i|%T" 2>/dev/null || true`,
      'echo "===SACCT==="',
      `sacct -n -P -X -j ${joined} -o JobID,State,ExitCode 2>/dev/null || true`,
    )
  } else if (scheduler === 'lsf' && ids.length > 0) {
    parts.push(
      'echo "===BJOBS==="',
      `bjobs -noheader -o "jobid stat exit_code" ${ids.join(' ')} 2>/dev/null || true`,
    )
  } else if (scheduler === 'direct' && ids.length > 0) {
    parts.push(
      'echo "===PIDS==="',
      ...ids.map((pid) => `if kill -0 ${pid} 2>/dev/null; then echo "${pid}|RUNNING"; else echo "${pid}|GONE"; fi`),
    )
  }

  parts.push('echo "===EXITS==="')
  for (const n of nodes) {
    parts.push(
      `if [ -f ${remotePathQuote(n.workDir + '/.aimlab-exit.json')} ]; then printf "%s|" ${shellQuote(n.nodeId)}; cat ${remotePathQuote(n.workDir + '/.aimlab-exit.json')}; fi`,
    )
  }
  return parts.join('\n')
}

export function mapSlurmState(rawState: string): JobStatus {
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

export function mapLsfState(rawState: string): JobStatus {
  const s = rawState.trim().toUpperCase()
  if (s === 'PEND' || s === 'WAIT' || s === 'PROV') return 'queued'
  if (s === 'RUN') return 'running'
  if (s === 'DONE') return 'completed'
  if (s === 'EXIT' || s === 'ZOMBI') return 'failed'
  return 'unknown'
}

export interface ParsedPollNodeUpdate {
  readonly status?: JobStatus
  readonly exitCode?: number | null
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly errorSummary?: string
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

  const exitByNode = new Map<string, { attemptId: string; exitCode: number; startedAt?: string; finishedAt?: string }>()
  for (const line of sections.EXITS ?? []) {
    const sep = line.indexOf('|')
    if (sep <= 0) continue
    const nodeId = line.slice(0, sep)
    try {
      const parsed = JSON.parse(line.slice(sep + 1)) as { attemptId?: string; exitCode?: number; startedAt?: string; finishedAt?: string }
      if (typeof parsed.attemptId === 'string' && typeof parsed.exitCode === 'number' && Number.isInteger(parsed.exitCode)) {
        exitByNode.set(nodeId, {
          attemptId: parsed.attemptId,
          exitCode: parsed.exitCode,
          startedAt: parsed.startedAt,
          finishedAt: parsed.finishedAt,
        })
      }
    } catch {
      // Ignore malformed partial exit file.
    }
  }

  const squeueById = new Map<string, JobStatus>()
  for (const line of sections.SQUEUE ?? []) {
    const [id, st] = line.split('|')
    if (id && st) squeueById.set(id.trim(), mapSlurmState(st))
  }

  const sacctById = new Map<string, { status: JobStatus; exitCode?: number }>()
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

  const bjobsById = new Map<string, { status: JobStatus; exitCode?: number }>()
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
    const exitInfo = exitByNode.get(node.nodeId)
    if (exitInfo?.attemptId === node.attemptId) {
      updates.set(node.nodeId, {
        status: exitInfo.exitCode === 0 ? 'completed' : 'failed',
        exitCode: exitInfo.exitCode,
        startedAt: exitInfo.startedAt,
        finishedAt: exitInfo.finishedAt,
        errorSummary: exitInfo.exitCode === 0 ? undefined : `Exited with code ${exitInfo.exitCode}`,
      })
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
  readonly status?: JobStatus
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
    status?: JobStatus
    exitCode?: number | null
    startedAt?: string
    finishedAt?: string
  } = {}

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line) as {
          attemptId?: string
          exitCode?: number
          startedAt?: string
          finishedAt?: string
        }
        if (typeof parsed.exitCode === 'number' && Number.isInteger(parsed.exitCode) && parsed.attemptId === attemptId) {
          result.status = parsed.exitCode === 0 ? 'completed' : 'failed'
          result.exitCode = parsed.exitCode
          result.startedAt = parsed.startedAt
          result.finishedAt = parsed.finishedAt
        }
      } catch {}
      continue
    }

    if (scheduler === 'slurm' && line.includes('|') && line.includes(attemptId)) {
      const parts = line.split('|')
      const jid = parts[0]?.trim()
      const st = parts[1]?.trim()
      if (jid && /^\d+$/.test(jid)) result.schedulerJobId = jid
      if (st && !result.status) result.status = mapSlurmState(st)
      if (parts.length >= 4 && parts[2]?.includes(':')) {
        const code = Number(parts[2].split(':')[0])
        if (Number.isFinite(code) && result.exitCode === undefined) result.exitCode = code
      }
      continue
    }

    if (scheduler === 'lsf') {
      const parts = line.split(/\s+/)
      if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
        result.schedulerJobId = parts[0]
        if (!result.status) result.status = mapLsfState(parts[1])
      }
    }
  }

  return result
}

export function buildStopJobCommand(
  scheduler: SchedulerKind,
  target: { readonly schedulerJobIds: readonly string[]; readonly attemptIds: readonly string[] },
): string {
  const ids = [...new Set(target.schedulerJobIds.map((s) => s.trim()).filter((s) => /^\d+$/.test(s)))]
  const attempts = [...new Set(target.attemptIds.map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_.-]+$/.test(s)))]

  const lines: string[] = []
  if (scheduler === 'slurm') {
    if (ids.length > 0) {
      lines.push(`scancel ${ids.join(' ')} 2>/dev/null || true`)
    }
    if (attempts.length > 0) {
      const patterns = attempts.flatMap((att) => [`aimlab:${att}`, `aimlab:${att}-*`]).join('|')
      lines.push(
        `EXTRA_IDS=$(squeue -h -o "%i|%k" 2>/dev/null | while IFS='|' read -r jid cmt; do case "$cmt" in ${patterns}) printf '%s ' "$jid" ;; esac; done)`,
        'if [ -n "$EXTRA_IDS" ]; then scancel $EXTRA_IDS 2>/dev/null || true; fi',
      )
    }
  } else if (scheduler === 'lsf') {
    if (ids.length > 0) {
      lines.push(`bkill ${ids.join(' ')} 2>/dev/null || true`)
    }
    if (attempts.length > 0) {
      const patterns = attempts.flatMap((att) => [`aimlab_${att}`, `aimlab_${att}-*`]).join('|')
      lines.push(
        `EXTRA_IDS=$(bjobs -noheader -o "jobid job_name" 2>/dev/null | while read -r jid jname; do case "$jname" in ${patterns}) printf '%s ' "$jid" ;; esac; done)`,
        'if [ -n "$EXTRA_IDS" ]; then bkill $EXTRA_IDS 2>/dev/null || true; fi',
      )
    }
  } else {
    for (const pid of ids) {
      lines.push(`kill -TERM -${pid} ${pid} 2>/dev/null || true; sleep 0.3; kill -KILL -${pid} ${pid} 2>/dev/null || true`)
    }
  }
  lines.push('echo "AIMLAB_STOP_OK"')
  return lines.join('\n')
}
