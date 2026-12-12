import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { relayFiles } from '../src/ssh/relay-files.ts'
import {
  buildBatchedDagSubmitCommand,
  buildBatchedPollCommand,
  buildRunWrapperScript,
  buildSlurmHeader,
  buildStopJobCommand,
  parseBatchedPollOutput,
  parseReconcileOutput,
  resolveSchedulerDefaults,
} from '../src/jobs/scripts.ts'
import { normalizeSlurmOptions } from '../src/shared/slurm.ts'
import type { JobNodeState, ResourceRecord, SshConfig } from '../src/shared/types.ts'
import { buildWslPtyArgs, spawnWslPty } from '../src/ssh/terminal.ts'
import {
  buildControlMasterArgs,
  buildMuxExecArgs,
  buildSftpArgs,
  detectWslAvailable,
  parseClusterProbeOutput,
  remotePathQuote,
  resolveTransportMode,
  SshManager,
  toWslPath,
  truncateHeadTail,
} from '../src/ssh/transport.ts'
import { buildRelaySshArgs, buildWinSshArgs, openWinRelay, type PtySpawner, type WinRelaySession } from '../src/ssh/win-relay.ts'

import type { StateDatabase } from '../src/storage/db.ts'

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

  const wslPtyArgs = buildWslPtyArgs(110, 32, ['ssh', '-M', '-l', 'researcher', 'bastion.example.edu'])
  assert.equal(wslPtyArgs[0], '--')
  assert.equal(wslPtyArgs[1], 'python3')
  assert.ok(wslPtyArgs[4].includes('pty.fork()'))
  assert.equal(wslPtyArgs[5], '110')
  assert.equal(wslPtyArgs[6], '32')
  assert.equal(wslPtyArgs[7], 'ssh')
})

test('Slurm options reject extra arguments, reserved fields and malformed values', () => {
  for (const name of [
    'comment', 'comm', 'dependency', 'output', 'error', 'job-name', 'job_name', 'chdir',
    'parsable', 'quiet', 'wait', 'wrap', 'array', 'test-only', 'version', 'qos', 'clusters',
    'reservation --wait', 'bad\nkey', '--constraint', 'constraint=x', 'A',
  ]) {
    assert.throws(() => normalizeSlurmOptions({ slurmOptions: { [name]: 'x' } }), /slurmOptions/)
  }
  for (const value of ['a\n#SBATCH --wait', 'a\r', 'a\t--quiet', 'a --wrap=x', '--quiet', 'x#', 'a\\', '"', '', false, null, 12]) {
    assert.throws(() => normalizeSlurmOptions({ qos: value }), /Slurm/)
    assert.throws(() => normalizeSlurmOptions({ slurmOptions: { constraint: value } }), /Slurm/)
  }
  for (const slurmOptions of [[], 'text', false, null, { time: true }]) {
    assert.throws(() => normalizeSlurmOptions({ slurmOptions }), /Slurm/)
  }
  assert.throws(() => normalizeSlurmOptions({ slurmOptions: { partition: 'p' } }, { defaults: true }), /专属字段/)
})

test('Slurm defaults and per-job options merge without changing resource settings', () => {
  const resource: ResourceRecord = {
    id: 'c1', name: 'Cluster', kind: 'ssh', scheduler: 'slurm', toolEnvs: {},
    schedulerDefaults: {
      partition: 'gpu', account: 'science', cpus: 2, gpus: 1, qos: 'normal',
      slurmOptions: { constraint: 'a100', exclusive: true, 'site-tag': 'lab' },
    },
    createdAt: '', updatedAt: '',
  }
  const options = { jobName: 'sample', attemptId: 'att-1', workDir: '~/run' }
  const defaults = resolveSchedulerDefaults(resource, {
    qos: 'high',
    slurmOptions: { partition: 'special', constraint: '[h100|a100]&gpu', reservation: 'team-1' },
  })
  const script = buildSlurmHeader({ ...options, defaults })
  assert.deepEqual(script.split('\n').filter((line) => line.startsWith('#SBATCH')).slice(5), [
    '#SBATCH --qos=high', '#SBATCH --partition=special', '#SBATCH --account=science',
    '#SBATCH --cpus-per-task=2', '#SBATCH --gres=gpu:1', '#SBATCH --constraint=[h100|a100]&gpu',
    '#SBATCH --exclusive', '#SBATCH --site-tag=lab', '#SBATCH --reservation=team-1',
  ])
  const original = buildSlurmHeader({ ...options, defaults: resolveSchedulerDefaults(resource) })
  assert.match(original, /--qos=normal\n#SBATCH --partition=gpu/)
  assert.match(original, /--constraint=a100/)
  assert.doesNotMatch(original, /--reservation/)
  const lsf = resolveSchedulerDefaults({ ...resource, scheduler: 'lsf' })
  assert.equal(lsf?.qos, undefined)
  assert.equal(lsf?.slurmOptions, undefined)
})

test('Slurm & LSF batched DAG submit scripts chain dependencies and include exit trap + AOTI gate', () => {
  const wrapper = buildRunWrapperScript({
    attemptId: 'att-123',
    command: 'gpu-sampling',
    envActivate: 'conda activate pygas',
    preCommands: ["if [ -e '../n1/restart.xyz' ]; then ln -sf '../n1/restart.xyz' 'restart.xyz'; fi"],
    biasValidation: { required: true, explicitAoti: true, command: 'check-engine --load bias.pt --aoti' },
  })
  assert.match(wrapper, /trap aimlab_write_exit EXIT/)
  assert.match(wrapper, /\.aimlab-exit\.json/)
  assert.match(wrapper, /ln -sf '\.\.\/n1\/restart\.xyz'/)
  assert.match(wrapper, /check-engine --load bias\.pt --aoti[\s\S]*exit "\$validation_status"[\s\S]*gpu-sampling/)
  assert.throws(() => buildRunWrapperScript({
    attemptId: 'missing', command: 'compute', biasValidation: { required: true },
  }), /biasValidation.command/)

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
  const resolved = resolveSchedulerDefaults(resWithDefaults)
  assert.equal(resolved?.partition, 'a100-gpu')
  assert.equal(resolved?.queue, 'gpu_normal')

  const resWithoutDefaults: ResourceRecord = {
    ...resWithDefaults,
    schedulerDefaults: undefined,
  }
  assert.equal(resolveSchedulerDefaults(resWithoutDefaults)?.partition, undefined)
  assert.equal(resolveSchedulerDefaults(resWithoutDefaults)?.queue, undefined)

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

const localRelayPty: PtySpawner = (file, args, { cols, rows }) => {
  const pty = spawnWslPty(cols, rows, [file, ...args])
  return {
    ...pty,
    // Model an upstream canonical terminal that the Python worker cannot set raw,
    // including the bootstrap command whose size depends on the compressed worker.
    write: (data) => pty.write(data.split(/([\r\n])/).map((line) => line.slice(0, 4095)).join('')),
  }
}

const POSIX_TEST_SHELL = { file: '/bin/sh', args: ['-i'] }

test('openWinRelay completes echoing handoff and transfers binary through a canonical upstream', { timeout: 15_000 }, async (t) => {
  if (process.platform === 'win32' && !detectWslAvailable()) {
    t.skip('WSL PTY not available on this Windows host')
    return
  }

  const lostReasons: string[] = []
  const relay = openWinRelay(
    localRelayPty,
    SAMPLE_SSH,
    () => {},
    (reason) => lostReasons.push(reason),
    { useWsl: true, commandOverride: POSIX_TEST_SHELL },
  )
  try {
    await new Promise((r) => setTimeout(r, 300))
    const handoff = await Promise.all([relay.confirmAuthenticated(), relay.confirmAuthenticated()])
    assert.deepEqual(handoff, [true, true], 'Expected shell confirmation over echoing PTY')
    await Promise.all([relay.startRelay(), relay.startRelay()])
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

    // Saturate the PTY output queues while multiplexing data and a ping.
    const [burst, fast] = await Promise.all([
      relay.exec("python3 -c \"print('A'*2097152)\""),
      relay.exec('printf FAST; exit 7'),
      relay.check(),
    ])
    assert.equal(burst.exitCode, 0)
    assert.equal(burst.stdout.trim().length, 2097152)
    assert.deepEqual(fast, { stdout: 'FAST', stderr: '', exitCode: 7 })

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
    const tmp = mkdtempSync(join(process.cwd(), '.relay-fixture-'))
    const srcBin = join(tmp, 'src.bin')
    const dstBin = join(tmp, 'dst.bin')
    const remoteBin = `./${basename(tmp)}/uploaded.bin`
    try {
      const payload = randomBytes(150 * 1024)
      const expectedSha = createHash('sha256').update(payload).digest('hex')
      writeFileSync(srcBin, payload)
      const remoteOther = `${remoteBin}.other`
      const [up, other] = await Promise.all([
        relay.putFile(srcBin, remoteBin),
        relay.putStream(Readable.from([Buffer.from('parallel')]), remoteOther),
        relay.check(),
      ])
      assert.equal(up.bytes, payload.byteLength)
      assert.equal(other.bytes, 8)
      const dl = await relay.getFile(remoteBin, dstBin)
      assert.equal(dl.bytes, payload.byteLength)
      const actualSha = createHash('sha256').update(readFileSync(dstBin)).digest('hex')
      assert.equal(actualSha, expectedSha)
      assert.equal((await relay.exec(`cat ${remoteOther}`)).stdout, 'parallel')
      await relay.exec(`rm -f ${remoteOther}`)

      await assert.rejects(relay.putFile(join(tmp, 'missing.bin'), remoteBin), /ENOENT/)
      const badSource = Readable.from((async function* () {
        yield Buffer.from('not a complete archive')
        throw new Error('producer failed after writing')
      })())
      await assert.rejects(relay.putStream(badSource, remoteBin), /producer failed/)
      await assert.rejects(relay.putStream(new Readable({ read() {} }), remoteBin, 100), /upload timed out/)
      await assert.rejects(relay.putStream(Readable.from([Buffer.from('not a complete archive')]), remoteBin, 1000,
        Promise.reject(new Error('tar nonzero'))), /tar nonzero/)
      await assert.rejects(relay.getFile(`${remoteBin}.missing`, dstBin), /No such file/)
      assert.equal(createHash('sha256').update(readFileSync(dstBin)).digest('hex'), expectedSha)
      await relay.getFile(remoteBin, dstBin)
      assert.equal(createHash('sha256').update(readFileSync(dstBin)).digest('hex'), expectedSha)
      await assert.rejects(relay.exec('sleep 1', 100), /timed out/)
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

for (const fault of ['ACK offset mismatch', 'fend timeout', 'missing upload fragment', 'truncated input frame', 'missing download frame'] as const) {
  test(`relay file protocol rejects ${fault}`, { timeout: 10_000 }, async (t) => {
    if (process.platform === 'win32' && !detectWslAvailable()) {
      t.skip('WSL PTY not available on this Windows host')
      return
    }
    const tmp = mkdtempSync(join(process.cwd(), '.relay-fixture-'))
    const remote = `./${basename(tmp)}/remote.bin`
    const local = join(tmp, 'local.bin')
    const pty = localRelayPty(POSIX_TEST_SHELL.file, POSIX_TEST_SHELL.args, { cols: 120, rows: 30 })
    let dropped = false
    let writesAfterDrop = 0
    let signalDropped: () => void = () => {}
    const droppedUploadFrame = new Promise<void>((resolve) => { signalDropped = resolve })
    const spawner: PtySpawner = () => ({
      ...pty,
      write(line) {
        if (fault === 'truncated input frame' && !dropped && /^\d+:\+:\d+:/.test(line)) {
          dropped = true
          pty.write(line.slice(0, -5) + '\n')
          return
        }
        if (dropped) writesAfterDrop++
        if (fault === 'missing upload fragment' && !dropped) {
          const frame = /^\d+:\.:\d+:([A-Za-z0-9+/=]+)\n$/.exec(line)
          if (frame && JSON.parse(Buffer.from(frame[1], 'base64').toString())[0] === 'fdata') {
            dropped = true
            signalDropped()
            return
          }
        }
        pty.write(line)
      },
      onData(cb) {
        let pending = ''
        pty.onData((data) => {
          pending += data
          let end: number
          while ((end = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, end + 1)
            pending = pending.slice(end + 1)
            if (fault === 'fend timeout' && line.includes('"fok"') && line.includes('"fend"')) continue
            if (fault === 'missing download frame' && line.includes('"data"')) continue
            cb(fault === 'ACK offset mismatch' ? line.replace(/"fdata",\d+/, '"fdata",999999') : line)
          }
        })
      },
    })
    const relay = openWinRelay(spawner, SAMPLE_SSH, () => {}, () => {}, { commandOverride: POSIX_TEST_SHELL })
    try {
      // The auth proof is emitted on its own newline independently of the prompt.
      assert.equal(await relay.confirmAuthenticated(), true)
      await relay.startRelay()
      writeFileSync(local, 'existing destination')
      if (fault === 'truncated input frame') {
        const command = `printf should-not-run > ${remotePathQuote(remote)}; # ${'A'.repeat(9000)}`
        await assert.rejects(relay.exec(command, 3000), /ssh_relay_exited|ssh_connection_closed/)
        assert.equal(existsSync(join(tmp, 'remote.bin')), false)
      } else if (fault === 'missing download frame') {
        writeFileSync(join(tmp, 'remote.bin'), randomBytes(96 * 1024))
        await assert.rejects(relay.getFile(remote, local), /ssh_relay_missing_frame/)
        assert.equal(readFileSync(local, 'utf8'), 'existing destination')
      } else if (fault === 'missing upload fragment') {
        const upload = assert.rejects(relay.putStream(Readable.from([randomBytes(88 * 1024)]), remote, 3000), /ssh_relay_exited|ssh_connection_closed/)
        await Promise.race([droppedUploadFrame, upload])
        assert.equal(dropped, true)
        // Native Windows reuses the recent fput ACK for 30 seconds. Expire
        // that cache so the next ping actually exposes the missing sequence.
        if (process.platform === 'win32') {
          await relay.check()
          assert.equal(writesAfterDrop, 0)
          const expired = performance.now() + 60_000
          t.mock.method(performance, 'now', () => expired)
        }
        await Promise.all([upload, assert.rejects(relay.check(), /ssh_relay_exited|ssh_connection_closed/)])
        assert.equal(writesAfterDrop, 1)
        assert.equal(relay.isClosed(), true)
        assert.equal(existsSync(join(tmp, 'remote.bin')), false)
      } else {
        await assert.rejects(relay.putStream(Readable.from([Buffer.from('upload')]), remote, 400),
          fault === 'fend timeout' ? /upload timed out/ : /ACK offset mismatch/)
        if (fault === 'ACK offset mismatch') {
          // Subsequent exec checks that fabort was processed before observing the filesystem.
          await relay.exec('true')
          assert.equal(existsSync(join(tmp, 'remote.bin')), false)
        }
      }
    } finally {
      relay.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
}

test('relay directory upload validates both tar completion and archive integrity before extraction', { timeout: 15_000 }, async (t) => {
  if (process.platform === 'win32' && !detectWslAvailable()) {
    t.skip('WSL PTY not available on this Windows host')
    return
  }
  assert.equal(remotePathQuote('~'), '"$HOME"')
  assert.equal(remotePathQuote('~/a b'), '"$HOME"\'/a b\'')
  assert.equal(remotePathQuote('/tmp/~'), "'/tmp/~'")
  const tmp = mkdtempSync(join(process.cwd(), '.relay-fixture-'))
  const local = join(tmp, 'source')
  const target = join(tmp, "directory with ' quote")
  const broken = join(tmp, 'broken-destination')
  const failed = join(tmp, 'failed-producer-destination')
  const remoteTmpDir = toWslPath(tmp)
  const resource = { id: 'fixture', name: 'local PTY fixture', kind: 'ssh', ssh: { ...SAMPLE_SSH, bastionMenu: true } } as ResourceRecord
  const manager = new SshManager({ getResource: () => resource } as unknown as StateDatabase, () => {})
  const relay = manager.startRelaySession(resource.id, () => localRelayPty(POSIX_TEST_SHELL.file, POSIX_TEST_SHELL.args, { cols: 120, rows: 30 }), () => {})
  try {
    const payload = randomBytes(192 * 1024)
    mkdirSync(local)
    writeFileSync(join(local, 'binary.dat'), payload)
    // Keep all data under the local fixture while testing ~/ on both ends.
    relay.writeAuth(`export HOME=${remotePathQuote(remoteTmpDir)}\r`)
    assert.equal(await relay.confirmAuthenticated(), true)
    await relay.startRelay()
    const result = await manager.transfer(resource.id, { direction: 'upload', localPath: local, remotePath: "~/directory with ' quote" })
    assert.equal(result.method, 'relay-native-tar')
    assert.ok((result.bytes ?? 0) > 84 * 1024)
    assert.deepEqual(readFileSync(join(target, 'binary.dat')), payload)
    const cwd = await manager.exec(resource.id, 'wc -c < binary.dat', { cwd: "~/directory with ' quote" })
    assert.equal(Number(cwd.stdout), payload.length)
    await relay.putFile(join(local, 'binary.dat'), '~/single.bin')
    const single = await manager.exec(resource.id, 'wc -c < single.bin', { cwd: '~' })
    assert.equal(Number(single.stdout), payload.length)

    // Keep one relay identity throughout each transfer, including pre-commit checks.
    const staged = {
      ...relay,
      async putStream(source, archive, timeout, beforeCommit) {
        const up = await relay.putStream(source, archive, timeout, beforeCommit)
        // Corrupt the exact staging file after an otherwise successful relay ACK.
        const truncate = await relay.exec(`truncate -s ${Math.floor(up.bytes / 2)} -- ${remotePathQuote(archive)}`)
        assert.equal(truncate.exitCode, 0)
        return up
      },
    } satisfies WinRelaySession
    manager.getRelay = () => staged
    await assert.rejects(manager.transfer(resource.id, { direction: 'upload', localPath: local, remotePath: '~/broken-destination' }), /tar validation or extract failed/)
    assert.equal(existsSync(broken), false)

    staged.putStream = (source, archive, timeout, beforeCommit) =>
      relay.putStream(source, archive, timeout, beforeCommit!.then(() => { throw new Error('tar failed (2): fixture') }))
    await assert.rejects(manager.transfer(resource.id, { direction: 'upload', localPath: local, remotePath: '~/failed-producer-destination' }), /tar failed \(2\)/)
    assert.equal(existsSync(failed), false)
  } finally {
    relay.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

for (const kind of ['text', 'binary', 'large'] as const) {
  test(`Windows native relay preserves 58 ${kind} files when fput is delayed`, {
    skip: process.platform !== 'win32' && 'Requires native Windows tar',
  }, (t) => verifyNativeArchive(t, kind))
}

async function verifyNativeArchive(t: TestContext, kind: 'text' | 'binary' | 'large') {
  const compressible = kind === 'text'
  const nativeTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  assert.ok(existsSync(nativeTar), 'Expected Windows System32 tar.exe')
  const tempRoot = realpathSync(tmpdir())
  const tmp = mkdtempSync(join(tempRoot, 'aimlab-windows-relay-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(tmp)), tempRoot)
    rmSync(tmp, { recursive: true, force: true })
  })
  const stage = join(tmp, 'workflow input')
  const unpacked = join(tmp, 'workflow output')
  const directories = Array.from({ length: 17 }, (_, index) => `node-${index + 1}`)
  for (const directory of directories) mkdirSync(join(stage, directory), { recursive: true })
  const size = (kind === 'large' ? 840 : 84) * 1024
  const each = Math.floor(size / 58)
  const files = Array.from({ length: 58 }, (_, index) => {
    const relativePath = join(directories[index % directories.length], `input-${index + 1}.bin`)
    const length = each + (index === 57 ? size - each * 58 : 0)
    const bytes = compressible ? Buffer.alloc(length, 'run 1000\n') : randomBytes(length)
    writeFileSync(join(stage, relativePath), bytes)
    return { relativePath, bytes }
  })

  const resource: ResourceRecord = {
    id: 'native-archive-fixture', name: 'Native archive fixture', kind: 'ssh', scheduler: 'direct',
    ssh: {
      host: 'fixture.invalid', port: 22, username: 'fixture', authMode: 'key',
      remoteWorkspaceRoot: '~/fixture', preferWslControlMaster: false,
    },
    toolEnvs: {}, createdAt: '', updatedAt: '',
  }
  const manager = new SshManager({ getResource: () => resource } as unknown as StateDatabase, () => {})
  manager.markAuthenticated(resource.id, resolveTransportMode(resource.ssh!, 'win32', false))
  // Model an already-authenticated peer. The fixture involves no ssh.exe, WSL, or remote shell.
  let uploaded: { readonly path: string; readonly archive: Buffer } | undefined
  const calls: string[] = []
  const relay = {
    isReady: () => true,
    isClosed: () => false,
    putStream: async (source, remotePath, _timeout, beforeCommit) => {
      calls.push('upload')
      assert.ok(beforeCommit, 'The relay must wait for tar completion before committing the archive')
      const chunks: Buffer[] = []
      let received = 0
      const peer = relayFiles(async () => {}, () => 1, ([op, id, offset, value]) => {
        if (op === 'fput') {
          const ready = () => peer.dispatch(['fok', id, op, 0])
          // A small archive can finish before the remote file even opens. A
          // large one needs the reader to start before the producer can exit.
          if (compressible) void beforeCommit.then(ready, () => {})
          else setTimeout(ready, 150)
        } else if (op === 'fdata') {
          assert.equal(offset, received)
          const chunk = Buffer.from(String(value), 'base64')
          chunks.push(chunk)
          received += chunk.byteLength
          peer.dispatch(['fok', id, op, received])
        } else if (op === 'fend') {
          const archive = Buffer.concat(chunks)
          assert.equal(offset, archive.length)
          assert.equal(value, createHash('sha256').update(archive).digest('hex'))
          uploaded = { path: remotePath, archive }
          peer.dispatch(['fok', id, op, received])
        }
      }, () => {})
      return peer.putStream(source, remotePath, 5000, beforeCommit)
    },
    exec: async (command) => {
      calls.push('finalize')
      assert.ok(uploaded)
      const archive = remotePathQuote(uploaded.path)
      assert.ok(command.includes(`gzip -t ${archive} && tar -tzf ${archive} >/dev/null && mkdir -p -- "$HOME"'/workflow-target' && tar -xzf ${archive}`), command)
      // Model the remote command with independent native gzip/tar decoding and extraction.
      gunzipSync(uploaded.archive)
      const listing = spawnSync(nativeTar, ['-tzf', '-'], { input: uploaded.archive, encoding: 'utf8', windowsHide: true })
      assert.equal(listing.status, 0, listing.stderr)
      mkdirSync(unpacked)
      const extraction = spawnSync(nativeTar, ['-xzf', '-', '-C', unpacked], { input: uploaded.archive, encoding: 'utf8', windowsHide: true })
      assert.equal(extraction.status, 0, extraction.stderr)
      return { stdout: '', stderr: '', exitCode: 0 }
    },
  } satisfies Pick<WinRelaySession, 'isReady' | 'isClosed' | 'putStream' | 'exec'>
  manager.getRelay = () => relay as WinRelaySession

  const report = await manager.transfer(resource.id, { direction: 'upload', localPath: stage, remotePath: '~/workflow-target' })
  assert.equal(report.method, 'relay-native-tar')
  assert.equal(report.bytes, uploaded?.archive.length)
  assert.deepEqual(calls, ['upload', 'finalize'])
  assert.deepEqual(readdirSync(unpacked, { recursive: true }).sort(), [...directories, ...files.map((file) => file.relativePath)].sort())
  let extractedBytes = 0
  for (const { relativePath, bytes } of files) {
    const actual = readFileSync(join(unpacked, relativePath))
    assert.deepEqual(actual, bytes, relativePath)
    extractedBytes += actual.length
  }
  assert.equal(extractedBytes, size)
}

test('buildStopJobCommand cancels explicit IDs and sweeps downstream DAG nodes by attemptId', () => {
  const slurmStop = buildStopJobCommand('slurm', {
    schedulerJobIds: ['101', '102', '101', 'not-numeric'],
    attemptIds: ['att-main', 'att-main-n2'],
  })
  assert.match(slurmStop, /scancel 101 102/)
  assert.match(slurmStop, /squeue -h -u "\$\(id -un\)" -o "%i\|%k"/)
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
