import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { ResourceRecord } from '../src/shared/types.ts'
import { SshManager } from '../src/ssh/transport.ts'
import type { StateDatabase } from '../src/storage/db.ts'

const resource: ResourceRecord = {
  id: 'fixture', name: 'Fixture', kind: 'ssh', scheduler: 'slurm', toolEnvs: {}, createdAt: '', updatedAt: '',
  ssh: { host: 'fixture.invalid', port: 22, username: 'fixture', authMode: 'key', remoteWorkspaceRoot: '~', preferWslControlMaster: false },
}
const host = 'login2\n===SCHED===\nslurm'
const responses = {
  HOST: host, QUEUES: 'gpu*|up|8|gpu:4|1-00:00', GPU: 'GPU 0: A100',
  ENV: '/opt/bin/my-tool', MODULES: 'cuda/12.0', CONDA: 'base * /opt/conda',
}
type Stage = keyof typeof responses

function fixture(t: TestContext, options: Partial<ResourceRecord> = {}) {
  const db = {
    current: { ...resource, ...options } as ResourceRecord | null,
    getResource() { return this.current },
    upsertResource(next: ResourceRecord) { this.current = next; return next },
  }
  const ssh = new SshManager(db as unknown as StateDatabase, () => {})
  const replies: Record<Stage, string | Error | Promise<string>> = { ...responses }
  const stages: Stage[] = []
  const commands: Partial<Record<Stage, string>> = {}
  const exec: SshManager['exec'] = async (_, command) => {
    const stage = command.match(/===([A-Z]+)===/)?.[1] as Stage
    stages.push(stage)
    commands[stage] = command
    const body = await replies[stage]
    if (body instanceof Error) throw body
    const stdout = `===${stage}===\n${body}\n===END===\n`
    return { exitCode: 0, stdout, stderr: '', output: stdout }
  }
  const { mock } = t.mock.method(ssh, 'exec', exec)
  return { db, ssh, replies, stages, commands, mock }
}

test('basic probes fetch all Slurm partitions or LSF queues without invoking software discovery', async (t) => {
  const names = Array.from({ length: 65 }, (_, i) => `queue${i}`)
  for (const scheduler of ['slurm', 'lsf'] as const) {
    const probeTimeoutSeconds = scheduler === 'slurm' ? 1 : 600
    const { ssh, replies, stages, commands, mock } = fixture(t, { scheduler, probeTimeoutSeconds })
    replies.HOST = `login2\n===SCHED===\n${scheduler}`
    replies.QUEUES = scheduler === 'slurm'
      ? ['sinfo: warning: site message', 'queue0*|up|8|gpu:4|1-00:00', ...names.map(name => `${name}|up|4|(null)|1-00:00`)].join('\n')
      : ['QUEUE_NAME PRIO STATUS', ...names.map(name => `${name} 20 Open:Active`)].join('\n')
    const { probe } = await ssh.probeResource(resource.id, { scope: 'basic' })
    assert.deepEqual(stages, ['HOST', 'QUEUES'])
    assert.equal(probe.scope, 'basic')
    assert.equal(probe.hostname, 'login2')
    assert.equal(probe.scheduler, scheduler)
    assert.deepEqual(probe.queues, names)
    assert.equal(probe.queuesRaw, replies.QUEUES)
    assert.match(commands.QUEUES!, scheduler === 'slurm' ? /\bsinfo\b/ : /\bbqueues\b/)
    assert.doesNotMatch(commands.QUEUES!, /\bhead\b/)
    for (const call of mock.calls) assert.equal(call.arguments[2]?.timeoutMs, probeTimeoutSeconds * 1000)
  }
})

test('overlapping basic and full probes share discovery and never start a new login', async (t) => {
  const { ssh, replies, stages, commands, mock } = fixture(t)
  let resume!: (body: string) => void
  replies.HOST = new Promise(resolve => { resume = resolve })
  const basic = ssh.probeResource(resource.id, { scope: 'basic' })
  await setImmediate()
  assert.deepEqual(stages, ['HOST'])
  const full = (name: string) => ssh.probeResource(resource.id, { executables: [name] })
  const pending = Promise.all([basic, full('my-tool'), full('extra-tool')])
  resume(host)
  const [first, second, third] = await pending
  assert.equal(first.probe.scope, 'basic')
  assert.equal(second.probe.scope, 'full')
  assert.deepEqual(third.probe, second.probe)
  assert.deepEqual([...stages].sort(), Object.keys(responses).sort())
  assert.match(commands.ENV!, /my-tool/)
  assert.match(commands.ENV!, /extra-tool/)
  assert.match(commands.MODULES!, /module -t avail/)
  assert.match(commands.CONDA!, /conda env list/)
  for (const { arguments: [, command, opts] } of mock.calls) {
    assert.equal(opts?.autoConnect, false)
    assert.equal(opts?.timeoutMs, 60_000)
    assert.doesNotMatch(command, /\bhead\b/)
    assert.match(command, /===END===/)
  }
})

test('basic refresh keeps software data for a later full probe with partial timeouts', async (t) => {
  const { ssh, replies, mock, db } = fixture(t, { probeTimeoutSeconds: 7 })
  const old = await ssh.probeResource(resource.id)
  const { probe: basic } = await ssh.probeResource(resource.id, { scope: 'basic' })
  assert.equal(basic.scope, 'basic')
  assert.equal(basic.envSummary, old.probe.envSummary)
  assert.equal(basic.gpuSummary, responses.GPU)
  assert.equal(basic.executables, responses.ENV)
  assert.equal(basic.modules, responses.MODULES)
  assert.equal(basic.condaEnvs, responses.CONDA)
  replies.QUEUES = replies.MODULES = new Error('Remote command timed out after 7000ms')
  replies.GPU = 'GPU 0: H100'
  replies.CONDA = 'new-env /opt/envs/new-env'
  const { probe } = await ssh.probeResource(resource.id)
  assert.deepEqual(probe.queues, ['gpu'])
  assert.equal(probe.queuesRaw, old.probe.queuesRaw)
  assert.match(probe.envSummary!, /cuda\/12\.0/)
  assert.match(probe.envSummary!, /new-env/)
  assert.match(probe.gpuSummary!, /H100/)
  const stale = probe.warnings?.filter(line => /上次|保留|陈旧|缓存|历史|stale|previous|cache/i.test(line)) ?? []
  assert.ok(stale.some(line => /队列|分区|queues?|sinfo/i.test(line)))
  assert.ok(stale.some(line => /模块|module/i.test(line)))
  assert.deepEqual(db.current?.clusterProbe, probe)
  for (const call of mock.calls) assert.equal(call.arguments[2]?.timeoutMs, 7000)
})

test('invalid executable names run nothing and a failed host probe cannot replace cached data', async (t) => {
  const { ssh, replies, stages, db } = fixture(t)
  for (const name of ['my tool', '../bin/tool', 'tool;other']) {
    await assert.rejects(ssh.probeResource(resource.id, { executables: [name] }))
  }
  assert.deepEqual(stages, [])
  const previous = await ssh.probeResource(resource.id)
  replies.HOST = new Error('Remote command timed out after 60000ms')
  await assert.rejects(ssh.probeResource(resource.id), /timed out/)
  assert.deepEqual(db.current?.clusterProbe, previous.probe)
  replies.HOST = 'login2\n===SCHED===\nunknown'
  await assert.rejects(ssh.probeResource(resource.id))
  assert.deepEqual(db.current?.clusterProbe, previous.probe)
})

test('a pending probe preserves concurrent edits and cannot overwrite a changed or deleted connection', async (t) => {
  for (const change of ['edit', 'replace', 'delete']) {
    const { db, ssh, replies } = fixture(t)
    let resume!: (body: string) => void
    replies.QUEUES = new Promise(resolve => { resume = resolve })
    const pending = ssh.probeResource(resource.id, { scope: 'basic' })
    await setImmediate()
    const edited: ResourceRecord = {
      ...resource, name: 'Edited', scheduler: 'lsf', schedulerDefaults: { queue: 'cpu', account: 'new' },
      clusterProbe: { probedAt: '', skillName: 'custom', scheduler: 'lsf', queues: [], queuesRaw: '' },
    }
    db.current = change === 'delete' ? null : change === 'replace'
      ? { ...resource, ssh: { ...resource.ssh!, host: 'replacement.invalid' } }
      : edited
    const latest = db.current
    resume(responses.QUEUES)
    if (change === 'edit') {
      await pending
      assert.equal(db.current?.name, edited.name)
      assert.equal(db.current?.scheduler, edited.scheduler)
      assert.deepEqual(db.current?.schedulerDefaults, edited.schedulerDefaults)
      assert.equal(db.current?.clusterProbe?.skillName, 'custom')
      assert.deepEqual(db.current?.clusterProbe?.queues, ['gpu'])
    } else {
      await assert.rejects(pending)
      assert.equal(db.current, latest)
    }
  }
})
