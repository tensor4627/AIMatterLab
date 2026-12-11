import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildBatchedDagSubmitCommand,
  buildBatchedPollCommand,
  buildRunWrapperScript,
  buildStopJobCommand,
  parseBatchedPollOutput,
  parseReconcileOutput,
  resolveSchedulerDefaults,
} from '../src/jobs/scripts.ts'
import type { JobNodeState, PluginSettings, ResourceRecord, SshConfig } from '../src/shared/types.ts'
import { buildWslPtyArgs, spawnWslPty } from '../src/ssh/terminal.ts'
import {
  buildControlMasterArgs,
  buildMuxExecArgs,
  buildSftpArgs,
  detectWslAvailable,
  parseClusterProbeOutput,
  resolveTransportMode,
  toWslPath,
  truncateHeadTail,
} from '../src/ssh/transport.ts'
import { buildRelaySshArgs, buildWinSshArgs, openWinRelay } from '../src/ssh/win-relay.ts'

const SAMPLE_SSH: SshConfig = {
  host: 'cluster.nju.edu.cn',
  port: 22,
  username: 'researcher',
  authMode: 'interactive_2fa',
  proxyJump: 'bastion@jump.nju.edu.cn:22',
  remoteWorkspaceRoot: '/home/researcher/work',
}

test('SSH transport resolves ControlMaster on POSIX/WSL and win_relay on pure Windows', () => {
  assert.equal(resolveTransportMode(SAMPLE_SSH, 'linux', false), 'controlmaster')
  assert.equal(resolveTransportMode(SAMPLE_SSH, 'darwin', false), 'controlmaster')
  assert.equal(resolveTransportMode(SAMPLE_SSH, 'win32', true), 'wsl_controlmaster')
  assert.equal(resolveTransportMode(SAMPLE_SSH, 'win32', false), 'win_relay')
  assert.equal(resolveTransportMode({ ...SAMPLE_SSH, bastionMenu: true }, 'linux', false), 'win_relay')
  assert.equal(resolveTransportMode({ ...SAMPLE_SSH, bastionMenu: true }, 'win32', true), 'win_relay')

  const cmArgs = buildControlMasterArgs(SAMPLE_SSH, '/tmp/aml.sock')
  assert.ok(cmArgs.includes('-M'))
  assert.ok(cmArgs.includes('ControlMaster=yes'))
  assert.ok(cmArgs.includes('BatchMode=no'))
  assert.ok(cmArgs.includes('-J'))

  const muxArgs = buildMuxExecArgs(SAMPLE_SSH, '/tmp/aml.sock', { command: 'squeue' })
  assert.ok(muxArgs.includes('BatchMode=yes'))
  assert.ok(muxArgs.includes('ControlMaster=no'))
  assert.equal(muxArgs[muxArgs.length - 1], 'squeue')

  const winArgs = buildWinSshArgs({ ...SAMPLE_SSH, authMode: 'key', identityFile: 'C:\\keys\\id_ed25519' })
  assert.ok(winArgs.includes('BatchMode=yes'))
  assert.ok(winArgs.includes('-i'))
  assert.equal(winArgs[winArgs.indexOf('-F') + 1], 'NUL')

  const linuxRelayArgs = buildRelaySshArgs(SAMPLE_SSH, 'linux')
  assert.equal(linuxRelayArgs[linuxRelayArgs.indexOf('-F') + 1], '/dev/null')

  assert.equal(toWslPath('D:\\data\\traj.xyz'), '/mnt/d/data/traj.xyz')
  assert.equal(toWslPath('/home/u/run.in'), '/home/u/run.in')
  const sftpArgs = buildSftpArgs(SAMPLE_SSH, '/tmp/aml.sock')
  assert.ok(sftpArgs.includes('ControlPath=/tmp/aml.sock'))
  assert.ok(sftpArgs.includes('-b'))
  assert.ok(sftpArgs.includes('-'))

  const wslPtyArgs = buildWslPtyArgs(110, 32, ['ssh', '-M', '-l', 'bastion-demo', 'bastion.example.edu'])
  assert.equal(wslPtyArgs[0], '--')
  assert.equal(wslPtyArgs[1], 'python3')
  assert.ok(wslPtyArgs[4].includes('pty.fork()'))
  assert.equal(wslPtyArgs[5], '110')
  assert.equal(wslPtyArgs[6], '32')
  assert.equal(wslPtyArgs[7], 'ssh')
})

test('Slurm & LSF batched DAG submit scripts chain dependencies and include exit trap + AOTI gate', () => {
  const wrapper = buildRunWrapperScript({
    attemptId: 'att-123',
    command: 'gpu-sampling',
    envActivate: 'conda activate pygas',
    preCommands: ["if [ -e '../n1/restart.xyz' ]; then ln -sf '../n1/restart.xyz' 'restart.xyz'; fi"],
    biasValidation: { required: true, explicitAoti: true },
  })
  assert.match(wrapper, /trap aimlab_write_exit EXIT/)
  assert.match(wrapper, /\.aimlab-exit\.json/)
  assert.match(wrapper, /ln -sf '\.\.\/n1\/restart\.xyz'/)
  assert.match(wrapper, /no fallback allowed/i)

  const settings: PluginSettings = {
    defaultResourceId: 'local',
    pollIntervalSec: 15,
    notifyOnJobDone: true,
    uiFontSize: 13,
    terminalFontSize: 13,
    defaultFlowLayout: 'graph',
    logTailLines: 200,
  }
  const resWithDefaults: ResourceRecord = {
    id: 'c1',
    name: 'Cluster',
    kind: 'ssh',
    scheduler: 'slurm',
    schedulerDefaults: {
      partition: 'a100-gpu',
      queue: 'gpu_normal',
    },
    toolEnvs: {},
    createdAt: '2026-12-11T00:00:00Z',
    updatedAt: '2026-12-11T00:00:00Z',
  }
  const resolved = resolveSchedulerDefaults(resWithDefaults, settings)
  assert.equal(resolved?.partition, 'a100-gpu')
  assert.equal(resolved?.queue, 'gpu_normal')

  const resWithoutDefaults: ResourceRecord = {
    ...resWithDefaults,
    schedulerDefaults: undefined,
  }
  assert.equal(resolveSchedulerDefaults(resWithoutDefaults, settings)?.partition, undefined)
  assert.equal(resolveSchedulerDefaults(resWithoutDefaults, settings)?.queue, undefined)

  const slurmCmd = buildBatchedDagSubmitCommand('slurm', [
    { nodeId: 'n1', workDir: '/work/n1', scriptName: 'job.slurm', parentNodeIds: [] },
    { nodeId: 'n2', workDir: '/work/n2', scriptName: 'job.slurm', parentNodeIds: ['n1'] },
  ])
  assert.match(slurmCmd, /sbatch --parsable\s+'job\.slurm'/)
  assert.match(slurmCmd, /--dependency=afterok:\$JID_0/)

  const lsfCmd = buildBatchedDagSubmitCommand('lsf', [
    { nodeId: 'n1', workDir: '/work/n1', scriptName: 'job.lsf', parentNodeIds: [] },
    { nodeId: 'n2', workDir: '/work/n2', scriptName: 'job.lsf', parentNodeIds: ['n1'] },
  ])
  assert.match(lsfCmd, /bsub -w "done\(\$JID_0\)" < 'job\.lsf'/)
})

test('Batched poll output parser prefers .aimlab-exit.json and parses squeue/sacct', () => {
  const nodes: JobNodeState[] = [
    {
      nodeId: 'job1:n1',
      label: 'N1',
      toolId: 'gpumd.md',
      resourceId: 'c1',
      scheduler: 'slurm',
      schedulerJobId: '1001',
      attemptId: 'att-1',
      localDir: '/tmp/n1',
      remoteDir: '/work/n1',
      status: 'running',
      paramsSnapshot: [],
      concreteFiles: [],
      outputs: [],
    },
    {
      nodeId: 'job1:n2',
      label: 'N2',
      toolId: 'pygas.reweight',
      resourceId: 'c1',
      scheduler: 'slurm',
      schedulerJobId: '1002',
      attemptId: 'att-2',
      localDir: '/tmp/n2',
      remoteDir: '/work/n2',
      status: 'queued',
      paramsSnapshot: [],
      concreteFiles: [],
      outputs: [],
    },
  ]

  const pollCmd = buildBatchedPollCommand('slurm', [
    { nodeId: 'job1:n1', schedulerJobId: '1001', workDir: '/work/n1' },
    { nodeId: 'job1:n2', schedulerJobId: '1002', workDir: '/work/n2' },
  ])
  assert.match(pollCmd, /squeue -h -j 1001,1002/)

  const fakeOut = [
    '===SQUEUE===',
    '1002|PENDING',
    '===SACCT===',
    '1001|COMPLETED|0:0',
    '===EXITS===',
    'job1:n1|{"attemptId":"att-1","exitCode":0,"startedAt":"2026-12-11T00:00:00Z","finishedAt":"2026-12-11T00:01:00Z"}',
  ].join('\n')

  const parsed = parseBatchedPollOutput('slurm', fakeOut, nodes)
  assert.equal(parsed.get('job1:n1')?.status, 'completed')
  assert.equal(parsed.get('job1:n1')?.exitCode, 0)
  assert.equal(parsed.get('job1:n2')?.status, 'queued')
})

test('truncateHeadTail bounds oversized remote command output', () => {
  const big = 'A'.repeat(6000) + 'B'.repeat(6000)
  const trimmed = truncateHeadTail(big, 2048)
  assert.ok(trimmed.length < 2500)
  assert.match(trimmed, /truncated/i)
})

test('parseReconcileOutput recovers unknown Slurm/LSF job state without resubmitting', () => {
  const slurmOut = [
    '54321|RUNNING|aimlab:att-xyz',
    '{"attemptId":"att-xyz","exitCode":0,"startedAt":"2026-12-11T01:00:00Z","finishedAt":"2026-12-11T01:05:00Z"}',
  ].join('\n')
  const match = parseReconcileOutput('slurm', slurmOut, 'att-xyz')
  assert.equal(match.schedulerJobId, '54321')
  assert.equal(match.status, 'completed')
  assert.equal(match.exitCode, 0)

  const lsfMatch = parseReconcileOutput('lsf', '88123 PEND', 'att-lsf')
  assert.equal(lsfMatch.schedulerJobId, '88123')
  assert.equal(lsfMatch.status, 'queued')
})

test('parseClusterProbeOutput detects Slurm/LSF/direct schedulers, queues, GPU and env summary', () => {
  const slurmProbe = parseClusterProbeOutput([
    '===HOST===',
    'login01.hpc.edu',
    '===SCHED===',
    'slurm',
    '===QUEUES===',
    'gpu*|up|8|gpu:a100:4|2-00:00:00',
    'cpu|up|32|(null)|7-00:00:00',
    '===GPU===',
    'GPU 0: NVIDIA A100-SXM4-80GB',
    '===ENV===',
    '/opt/gpumd/bin/gpumd',
    'base * /opt/conda',
  ].join('\n'))
  assert.equal(slurmProbe.hostname, 'login01.hpc.edu')
  assert.equal(slurmProbe.scheduler, 'slurm')
  assert.deepEqual(slurmProbe.queues, ['gpu', 'cpu'])
  assert.match(slurmProbe.gpuSummary!, /A100/)
  assert.match(slurmProbe.envSummary!, /gpumd/)

  const lsfProbe = parseClusterProbeOutput([
    '===HOST===',
    'lsf01',
    '===SCHED===',
    'lsf',
    '===QUEUES===',
    'QUEUE_NAME      PRIO STATUS',
    'gpu_v100         30  Open:Active',
    'normal           20  Open:Active',
    '===GPU===',
    '===ENV===',
  ].join('\n'))
  assert.equal(lsfProbe.scheduler, 'lsf')
  assert.deepEqual(lsfProbe.queues, ['gpu_v100', 'normal'])

  const directProbe = parseClusterProbeOutput('===HOST===\nlocalbox\n===SCHED===\ndirect\n===QUEUES===\n')
  assert.equal(directProbe.scheduler, 'direct')
  assert.deepEqual(directProbe.queues, [])
})

test('openWinRelay completes handoff, survives echoing PTY without false ssh_relay_exited, and runs exec', async (t) => {
  const canWsl = process.platform === 'win32' && detectWslAvailable()
  if (!canWsl && process.platform === 'win32') {
    t.skip('WSL PTY not available on this Windows host')
    return
  }

  const spawner = (file: string, args: string[], opts: { cols: number; rows: number }) =>
    spawnWslPty(opts.cols, opts.rows, [file, ...args])

  const lostReasons: string[] = []
  const relay = openWinRelay(
    spawner,
    SAMPLE_SSH,
    () => {},
    (reason) => lostReasons.push(reason),
    { useWsl: true, commandOverride: { file: '/bin/sh', args: ['-i'] } },
  )
  try {
    await new Promise((r) => setTimeout(r, 300))
    const ok = await relay.confirmAuthenticated()
    assert.equal(ok, true, 'Expected shell confirmation over echoing PTY')
    await relay.startRelay()
    const [, , , concurrentOut] = await Promise.all([
      relay.check(),
      relay.check(),
      relay.check(),
      relay.exec('echo CONCURRENT_OK'),
    ])
    assert.equal(concurrentOut.exitCode, 0)
    assert.match(concurrentOut.stdout, /CONCURRENT_OK/)
    const out = await relay.exec('echo RELAY_E2E_OK; uname -s')
    assert.equal(out.exitCode, 0)
    assert.match(out.stdout, /RELAY_E2E_OK/)

    // Heavy 100 KB stdout burst stress test (verifies non-blocking fd 1 queue in RELAY_PY)
    const burst = await relay.exec("python3 -c \"print('A'*102400)\"")
    assert.equal(burst.exitCode, 0)
    assert.equal(burst.stdout.trim().length, 102400)

    // Large 24 KB input payload stress test (verifies non-blocking write queue in POSIX_PTY_SHIM)
    const bigInput = await relay.exec(`python3 -c "s='${'B'.repeat(24000)}'; print(len(s))"`)
    assert.equal(bigInput.exitCode, 0)
    assert.equal(bigInput.stdout.trim(), '24000')

    // Sequential post-stress commands + health check (must stay alive cleanly)
    for (let i = 0; i < 5; i += 1) {
      const seqOut = await relay.exec(`echo SEQ_${i}`)
      assert.equal(seqOut.exitCode, 0)
      assert.equal(seqOut.stdout.trim(), `SEQ_${i}`)
    }

    // Native lossless 150 KB random binary file round-trip (putFile + getFile)
    const tmp = mkdtempSync(join(tmpdir(), 'aml-relay-bin-'))
    const srcBin = join(tmp, 'src.bin')
    const dstBin = join(tmp, 'dst.bin')
    const remoteBin = `/tmp/aml-test-bin-${process.pid}.dat`
    try {
      const payload = randomBytes(150 * 1024)
      const expectedSha = createHash('sha256').update(payload).digest('hex')
      writeFileSync(srcBin, payload)
      const up = await relay.putFile(srcBin, remoteBin)
      assert.equal(up.bytes, payload.byteLength)
      const dl = await relay.getFile(remoteBin, dstBin)
      assert.equal(dl.bytes, payload.byteLength)
      const actualSha = createHash('sha256').update(readFileSync(dstBin)).digest('hex')
      assert.equal(actualSha, expectedSha)
    } finally {
      await relay.exec(`rm -f ${remoteBin}`).catch(() => {})
      rmSync(tmp, { recursive: true, force: true })
    }

    await relay.check()
    assert.deepEqual(lostReasons, [])
  } finally {
    relay.close()
  }
})

test('buildStopJobCommand cancels explicit IDs and sweeps downstream DAG nodes by attemptId', () => {
  const slurmStop = buildStopJobCommand('slurm', {
    schedulerJobIds: ['101', '102', '101', 'not-numeric'],
    attemptIds: ['att-main', 'att-main-n2'],
  })
  assert.match(slurmStop, /scancel 101 102/)
  assert.match(slurmStop, /squeue -h -o "%i\|%k"/)
  assert.match(slurmStop, /aimlab:att-main\|aimlab:att-main-\*\|aimlab:att-main-n2\|aimlab:att-main-n2-\*/)
  assert.match(slurmStop, /AIMLAB_STOP_OK/)

  const lsfStop = buildStopJobCommand('lsf', {
    schedulerJobIds: ['8801'],
    attemptIds: ['att-lsf'],
  })
  assert.match(lsfStop, /bkill 8801/)
  assert.match(lsfStop, /bjobs -noheader -o "jobid job_name"/)
  assert.match(lsfStop, /aimlab_att-lsf\|aimlab_att-lsf-\*/)
  assert.match(lsfStop, /AIMLAB_STOP_OK/)

  const directStop = buildStopJobCommand('direct', {
    schedulerJobIds: ['43210'],
    attemptIds: ['att-dir'],
  })
  assert.match(directStop, /kill -TERM -43210 43210/)
  assert.match(directStop, /kill -KILL -43210 43210/)
  assert.match(directStop, /AIMLAB_STOP_OK/)
})
