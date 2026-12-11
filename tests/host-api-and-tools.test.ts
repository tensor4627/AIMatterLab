import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'
import type {
  DshCommandDefinition,
  DshHttpIncomingRequest,
  DshHttpServerResponse,
  DshPluginContext,
  DshSkillProvider,
  DshToolDefinition,
} from '../src/host/dsh-types.ts'
import { apply as applyHost } from '../src/host/index.ts'
import { registerAimlabTools } from '../src/host/tools.ts'
import { JobService } from '../src/jobs/service.ts'
import type { ResourceRecord } from '../src/shared/types.ts'
import { SshManager } from '../src/ssh/transport.ts'
import type { StateDatabase } from '../src/storage/db.ts'

function createMockContext() {
  const commands = new Map<string, DshCommandDefinition>()
  const tools = new Map<string, DshToolDefinition>()
  const skillFactories: Array<() => DshSkillProvider> = []
  const routes: Array<{ kind: string; path: string; handler: (req: any, res: any) => Promise<void> | void }> = []
  const promptSections: Array<{ name: string; text: unknown }> = []
  const disposeCallbacks: Array<() => void> = []
  let authRejection: 401 | 403 | undefined

  const ctx: DshPluginContext = {
    commands: {
      register(def) {
        commands.set(def.name, def)
        return () => commands.delete(def.name)
      },
    },
    skills: {
      registerProvider(factory) {
        skillFactories.push(factory)
        return () => {}
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    workingDirectory: {
      get: (s) => s.header.cwd || process.cwd(),
    },
    systemPrompt: {
      section(def) {
        promptSections.push(def)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    connection: {
      requestRejection: () => authRejection,
      admit: () => authRejection ? { rejection: authRejection } : { peer: { principal: { kind: 'owner' } } },
    },
    on(_event, fn) {
      disposeCallbacks.push(fn)
      return () => {}
    },
  }

  return {
    ctx,
    commands,
    tools,
    skillFactories,
    routes,
    promptSections,
    setAuthRejection: (code?: 401 | 403) => { authRejection = code },
    dispose: () => { for (const fn of disposeCallbacks) fn() },
  }
}

async function invokeHttp(
  routes: Array<{ path: string; handler: (req: any, res: any) => Promise<void> | void }>,
  method: string,
  url: string,
  body?: unknown,
) {
  const prefixRoute = routes.find((r) => url.startsWith(r.path))
  assert.ok(prefixRoute, `No route mounted for ${url}`)
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0)
  const req = Readable.from(payload.length > 0 ? [payload] : []) as unknown as DshHttpIncomingRequest & AsyncIterable<Buffer>
  Object.assign(req, { method, url, headers: { 'content-type': 'application/json' } })

  let statusCode = 200
  let outText = ''
  const headers: Record<string, string> = {}
  const res: DshHttpServerResponse = {
    get statusCode() { return statusCode },
    set statusCode(v: number) { statusCode = v },
    setHeader(k, v) { headers[k.toLowerCase()] = v },
    write(chunk) { outText += String(chunk); return true },
    end(chunk) { if (chunk) outText += String(chunk) },
  }
  await prefixRoute.handler(req, res)
  return { statusCode, headers, body: outText, json: () => JSON.parse(outText) as Record<string, any> }
}

test('Host does not mount HTTP endpoints without the connection service', () => {
  const mock = createMockContext()
  try {
    applyHost({ ...mock.ctx, connection: undefined })
    assert.equal(mock.routes.length, 0)
  } finally {
    mock.dispose()
  }
})

test('SSH tool status checks only the requested resource and does not authenticate', async (t) => {
  const mock = createMockContext()
  const resources: ResourceRecord[] = ['left', 'right'].map((id) => ({
    id, name: id, kind: 'ssh', scheduler: 'slurm', toolEnvs: {}, createdAt: '', updatedAt: '',
    ssh: { host: `${id}.invalid`, port: 22, username: 'fixture', authMode: 'key', remoteWorkspaceRoot: '~/fixture' },
  }))
  const db = { listResources: () => resources, getResource: (id: string) => resources.find((entry) => entry.id === id) } as unknown as StateDatabase
  const manager = new SshManager(db, () => {})
  const calls: Array<{ resourceId: string; autoConnect?: boolean }> = []
  t.mock.method(manager, 'checkAlive', async (resourceId: string, opts?: { autoConnect?: boolean }) => {
    calls.push({ resourceId, autoConnect: opts?.autoConnect })
    return { resourceId, state: 'disconnected' as const }
  })
  const unregister = registerAimlabTools(mock.ctx, {
    workflows: () => { throw new Error('Unexpected workflow access') },
    jobs: () => { throw new Error('Unexpected job access') },
    ssh: () => manager,
    emit: () => {},
  })
  t.after(unregister)
  const ssh = mock.tools.get('aimlab_ssh')
  assert.ok(ssh)
  const args = { action: 'status', resourceId: 'right' }
  const result = await ssh.execute(args, {
    callId: 'fixture-call', name: 'aimlab_ssh', arguments: args, signal: new AbortController().signal,
  }) as { resources: ResourceRecord[] }
  assert.deepEqual(result.resources.map((entry) => entry.id), ['right'])
  assert.deepEqual(calls, [{ resourceId: 'right', autoConnect: false }])
})

test('Host plugin registers /aimlab, 7 scientific skills, 3 tools, and authenticated HTTP+SSE routes', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aml-host-'))
  const wsDir = join(tmpDir, 'workspace')
  const prevDataDir = process.env.AIMLAB_DATA_DIR
  process.env.AIMLAB_DATA_DIR = join(tmpDir, 'data')

  const mock = createMockContext()
  try {
    applyHost(mock.ctx)

    assert.ok(mock.commands.has('aimlab'))
    assert.deepEqual([...mock.tools.keys()], ['aimlab_workflow', 'aimlab_job', 'aimlab_ssh'])
    assert.equal(mock.skillFactories.length, 1)
    assert.equal(mock.promptSections.length, 1)

    // Verify skills load cleanly
    const skillProvider = mock.skillFactories[0]()
    const candidates = await skillProvider.list()
    assert.equal(candidates.length, 7)
    const gpumdSkill = await skillProvider.get(candidates.find((c) => c.name === 'gpumd')!)
    assert.match(gpumdSkill.content, /run\.in/)
    const onboardingSkill = await skillProvider.get(candidates.find((c) => c.name === 'aimlab-onboarding')!)
    for (const term of ['工具', '工具组', '计算流程', '作业', '计算资源', '作业面板', '计算流程图', '参数面板', 'SSH 连接', '堡垒机菜单模式', '确认登录（转交连接）']) {
      assert.ok(onboardingSkill.content.includes(term), `Missing spec term in onboarding skill: ${term}`)
    }

    // Verify /aimlab command
    const cmdRes = await mock.commands.get('aimlab')!.handler({
      commandId: 'c1',
      agent: undefined,
      rawInput: 'status',
      signal: new AbortController().signal,
    })
    assert.equal(cmdRes.kind, 'success')
    assert.match(cmdRes.text!, /AIMatterLab 就绪/)

    // Verify Agent workflow upsert -> concrete file -> HTTP bootstrap -> annotation -> params update
    const agent = { id: 'a1', session: { id: 'sess-demo', header: { id: 'sess-demo', cwd: wsDir } } }
    const wfTool = mock.tools.get('aimlab_workflow')!
    const upserted = (await wfTool.execute({
      action: 'upsert',
      workflowId: 'wf-demo',
      title: 'Test MD',
      nodes: [
        {
          id: 'md1',
          label: 'MD Run',
          toolId: 'gpumd.md',
          toolName: 'GPUMD',
          command: 'echo ok',
          params: [
            {
              key: 'steps',
              label: 'Steps',
              tier: 1,
              type: 'number',
              value: 1000,
              fileRef: 'run_in',
              binding: { kind: 'line_regex', pattern: '^\\s*run\\s+(\\S+)', format: 'run {{value}}' },
            },
          ],
          concreteFiles: [
            { id: 'run_in', label: 'run.in', relativePath: 'run.in', format: 'key_value', content: 'run 500\n' },
          ],
        },
      ],
    }, { callId: 'call1', name: 'aimlab_workflow', arguments: {}, agent, signal: new AbortController().signal })) as { workflow: any }

    assert.equal(upserted.workflow.id, 'wf-demo')

    // HTTP auth rejection
    mock.setAuthRejection(401)
    const unauth = await invokeHttp(mock.routes, 'GET', '/aimlab/bootstrap?sessionId=sess-demo')
    assert.equal(unauth.statusCode, 401)
    mock.setAuthRejection(undefined)

    // Bootstrap
    const boot = await invokeHttp(mock.routes, 'GET', '/aimlab/bootstrap?sessionId=sess-demo')
    assert.equal(boot.statusCode, 200)
    const bootJson = boot.json()
    assert.equal(bootJson.workflows.length, 1)
    assert.equal(bootJson.skills.length, 7)
    assert.equal(bootJson.settings.uiFontSize, 13)
    assert.equal(bootJson.settings.terminalFontSize, 13)
    assert.equal(bootJson.settings.defaultFlowLayout, 'graph')
    assert.equal(bootJson.settings.logTailLines, 200)

    // Settings persistence & clamping via HTTP POST /aimlab/settings
    const updSettings = await invokeHttp(mock.routes, 'POST', '/aimlab/settings', {
      uiFontSize: 99,
      terminalFontSize: 5,
      defaultFlowLayout: 'overview',
      logTailLines: 5000,
    })
    assert.equal(updSettings.statusCode, 200)
    assert.equal(updSettings.json().settings.uiFontSize, 18)
    assert.equal(updSettings.json().settings.terminalFontSize, 10)
    assert.equal(updSettings.json().settings.defaultFlowLayout, 'overview')
    assert.equal(updSettings.json().settings.logTailLines, 2000)

    // SSE ready event
    const sse = await invokeHttp(mock.routes, 'GET', '/aimlab/events')
    assert.equal(sse.statusCode, 200)
    assert.match(sse.body, /"type":"ready"/)

    // Annotate via HTTP
    const annRes = await invokeHttp(mock.routes, 'POST', '/aimlab/workflows/annotate', {
      workflowId: 'wf-demo',
      scope: 'param',
      nodeId: 'md1',
      paramKey: 'steps',
      text: 'Increase steps to 5000',
    })
    assert.equal(annRes.statusCode, 200)
    assert.equal(annRes.json().workflow.annotations.length, 1)

    // External disk edit triggers 409 FILE_CONFLICT, resolved via /aimlab/workflows/sync
    const concretePath = upserted.workflow.nodes[0].concreteFiles[0].absolutePath
    writeFileSync(concretePath, 'run 4321\n', 'utf8')
    const conflictRes = await invokeHttp(mock.routes, 'POST', '/aimlab/workflows/params', {
      workflowId: 'wf-demo',
      nodeId: 'md1',
      updates: { steps: 9999 },
    })
    assert.equal(conflictRes.statusCode, 409)
    assert.equal(conflictRes.json().code, 'FILE_CONFLICT')

    const syncRes = await invokeHttp(mock.routes, 'POST', '/aimlab/workflows/sync', {
      workflowId: 'wf-demo',
      nodeId: 'md1',
    })
    assert.equal(syncRes.statusCode, 200)
    assert.equal(syncRes.json().workflow.nodes[0].params[0].value, 4321)

    // Verify runtime AGENTS.md prompt injection (strict spec/docs grounding, zero legacy terms)
    const promptFn = mock.promptSections[0].text as (ctx: { agent: unknown }) => string
    assert.equal(promptFn({ agent }), '')
    const modeRes = await invokeHttp(mock.routes, 'POST', '/aimlab/mode', { sessionId: 'sess-demo', enabled: true })
    assert.equal(modeRes.statusCode, 200)
    assert.deepEqual(modeRes.json(), { enabled: true })
    const promptText = promptFn({ agent })
    assert.match(promptText, /SPEC\.md/)
    assert.match(promptText, /docs\/DEVELOPMENT\.md/)
    assert.match(promptText, /严禁生造/)
    assert.match(promptText, /不输出防御性声明/)
    assert.doesNotMatch(promptText, /preset_overlay|workflow-plan|studio-worker|scientific_skill_catalog/)

    // Verify aimlab_ssh bind_env & aimlab_workflow save_tool/list_tools
    const sshTool = mock.tools.get('aimlab_ssh')!
    const statusOut = (await sshTool.execute({ action: 'status' }, {
      callId: 'call_status', name: 'aimlab_ssh', arguments: {}, agent, signal: new AbortController().signal,
    })) as { resources: Array<Record<string, unknown>> }
    assert.ok(Array.isArray(statusOut.resources))
    for (const [k, v] of Object.entries(statusOut.resources[0])) {
      assert.notEqual(v, undefined, `Expected JSON-clean resource key without undefined: ${k}`)
    }

    // Verify failed probe (bastion exec rejection) throws actionable error without overwriting scheduler or persisting fake probe
    const failingRes = (await invokeHttp(mock.routes, 'POST', '/aimlab/resources', {
      id: 'ssh-bastion-test',
      name: 'bastion-demo',
      kind: 'ssh',
      scheduler: 'slurm',
      ssh: { host: 'bastion.example.edu', port: 22, username: 'researcher', authMode: 'interactive_2fa', remoteWorkspaceRoot: '~/work' },
    })).json().resource
    assert.equal(failingRes.scheduler, 'slurm')
    await assert.rejects(
      async () => {
        const sshMgr = (await import('../src/ssh/transport.ts')).SshManager
        const origExec = sshMgr.prototype.exec
        sshMgr.prototype.exec = async () => ({
          exitCode: 105,
          stdout: '',
          stderr: 'exec request failed, try username/server/account as login name.',
          output: 'exec request failed, try username/server/account as login name.',
        })
        try {
          await sshTool.execute({ action: 'probe', resourceId: 'ssh-bastion-test' }, {
            callId: 'call_probe_fail', name: 'aimlab_ssh', arguments: {}, agent, signal: new AbortController().signal,
          })
        } finally {
          sshMgr.prototype.exec = origExec
        }
      },
      /堡垒机|账号\/资产IP\/目标账号/,
    )
    const afterFailedProbe = (await invokeHttp(mock.routes, 'GET', '/aimlab/bootstrap')).json().resources.find((r: any) => r.id === 'ssh-bastion-test')
    assert.equal(afterFailedProbe.scheduler, 'slurm')
    assert.equal(afterFailedProbe.clusterProbe, undefined)

    // Repeated healthy status notifications must not reset scheduler polling
    // backoff or start another remote probe. A real reconnect still resumes work.
    const reconnects = t.mock.method(JobService.prototype, 'onResourceReconnected', async () => {})
    const probes = t.mock.method(SshManager.prototype, 'probeResource', async () => { throw new Error('fixture probe') })
    let reconnect = false
    const health = t.mock.method(SshManager.prototype, 'checkAlive', async function (this: SshManager, resourceId: string) {
      if (reconnect) this.markAuthenticating(resourceId, 'win_relay')
      this.markAuthenticated(resourceId, 'win_relay')
      return this.getStatus(resourceId)
    })
    try {
      for (let i = 0; i < 3; i++) {
        await invokeHttp(mock.routes, 'POST', '/aimlab/ssh/check', { resourceId: failingRes.id })
      }
      assert.equal(reconnects.mock.callCount(), 1)
      assert.equal(probes.mock.callCount(), 1)
      reconnect = true
      await invokeHttp(mock.routes, 'POST', '/aimlab/ssh/check', { resourceId: failingRes.id })
      assert.equal(reconnects.mock.callCount(), 2)
      assert.equal(probes.mock.callCount(), 2)
    } finally {
      reconnects.mock.restore()
      probes.mock.restore()
      health.mock.restore()
    }

    const disconnect = t.mock.method(SshManager.prototype, 'disconnect', async () => {})
    try {
      const patchResource = (ssh: object) => invokeHttp(mock.routes, 'POST', '/aimlab/resources', {
        ...failingRes, schedulerDefaults: { partition: 'fixture' }, ssh,
      })
      const workspaceOnly = { ...failingRes.ssh, remoteWorkspaceRoot: '~/alternate', preferWslControlMaster: true }
      assert.equal((await patchResource(workspaceOnly)).statusCode, 200)
      assert.equal(disconnect.mock.callCount(), 0)
      const newIdentity = { ...workspaceOnly, identityFile: '/fixture-key' }
      const newJump = { ...newIdentity, proxyJump: 'fixture-jump' }
      assert.equal((await patchResource(newIdentity)).statusCode, 200)
      assert.equal((await patchResource(newJump)).statusCode, 200)
      assert.equal((await patchResource({ ...newJump, preferWslControlMaster: false })).statusCode, 200)
      assert.equal(disconnect.mock.callCount(), 3)
    } finally {
      disconnect.mock.restore()
    }

    const bound = (await sshTool.execute({
      action: 'bind_env',
      resourceId: 'local',
      toolId: 'gpumd.md',
      executable: '/opt/gpumd/gpumd',
      envActivate: 'module load gpumd',
      verifiedStatus: 'passed',
    }, { callId: 'call_env', name: 'aimlab_ssh', arguments: {}, agent, signal: new AbortController().signal })) as { resource: any }
    assert.equal(bound.resource.toolEnvs['gpumd.md'].executable, '/opt/gpumd/gpumd')
    assert.equal(bound.resource.toolEnvs['gpumd.md'].verifiedStatus, 'passed')

    // Verify aimlab_ssh save_skill for cluster & tool persists reusable skills dynamically
    const savedClusterSkill = (await sshTool.execute({
      action: 'save_skill',
      kind: 'cluster',
      resourceId: 'local',
      skillName: 'cluster-nju-gpu',
      defaultPartition: 'a100',
      account: 'chem-proj',
      gpus: 2,
      description: 'NJU GPU Slurm cluster defaults and queues',
      content: '# NJU GPU Cluster\nUse partition `a100` for GPU jobs.',
    }, { callId: 'call_cluster_skill', name: 'aimlab_ssh', arguments: {}, agent, signal: new AbortController().signal })) as { skill: any; resource: any }
    assert.equal(savedClusterSkill.skill.name, 'cluster-nju-gpu')
    assert.equal(savedClusterSkill.resource.schedulerDefaults.partition, 'a100')
    assert.equal(savedClusterSkill.resource.clusterProbe.skillName, 'cluster-nju-gpu')

    const savedToolSkill = (await sshTool.execute({
      action: 'save_skill',
      kind: 'tool',
      resourceId: 'local',
      toolId: 'custom.rdf',
      skillName: 'tool-custom-rdf-local',
      executable: '/opt/tools/rdf.py',
      envActivate: 'conda activate analysis',
      description: 'RDF analyzer env and usage on local machine',
      content: '# RDF Analyzer\nActivate `analysis` conda env before running `/opt/tools/rdf.py`.',
    }, { callId: 'call_tool_skill', name: 'aimlab_ssh', arguments: {}, agent, signal: new AbortController().signal })) as { skill: any; resource: any }
    assert.equal(savedToolSkill.skill.name, 'tool-custom-rdf-local')
    assert.equal(savedToolSkill.resource.toolEnvs['custom.rdf'].executable, '/opt/tools/rdf.py')

    const refreshedCandidates = await skillProvider.list()
    assert.equal(refreshedCandidates.length, 9)
    const loadedClusterSkill = await skillProvider.get(refreshedCandidates.find((c) => c.name === 'cluster-nju-gpu')!)
    assert.match(loadedClusterSkill.content, /partition `a100`/)

    await wfTool.execute({
      action: 'save_tool',
      tool: {
        id: 'custom.rdf',
        name: 'RDF Analyzer',
        category: 'analysis',
        description: 'Compute radial distribution function',
        manual: 'Run python rdf.py traj.xyz',
        command: 'python rdf.py',
        inputs: [{ name: 'traj', required: true }],
        outputs: [{ name: 'rdf.dat' }],
        params: [],
      },
    }, { callId: 'call_save_tool', name: 'aimlab_workflow', arguments: {}, agent, signal: new AbortController().signal })
    const toolList = (await wfTool.execute({ action: 'list_tools' }, {
      callId: 'call_list_tools', name: 'aimlab_workflow', arguments: {}, agent, signal: new AbortController().signal,
    })) as { skills: any[]; customTools: any[] }
    assert.equal(toolList.skills.length, 9)
    assert.ok(toolList.customTools.some((t) => t.id === 'custom.rdf'))

    // Submit custom local job via aimlab_job tool
    const jobTool = mock.tools.get('aimlab_job')!
    const submitted = (await jobTool.execute({
      action: 'submit',
      kind: 'custom',
      title: 'Echo Smoke',
      resourceId: 'local',
      command: 'echo AIMLAB_SMOKE_OK',
    }, { callId: 'call2', name: 'aimlab_job', arguments: {}, agent, signal: new AbortController().signal })) as { job: any }
    assert.equal(submitted.job.status, 'running')
    assert.match(promptFn({ agent }), /当前会话作业: 运行\/排队=1/)
    const otherSession = { ...agent, session: { ...agent.session, id: 'unrelated-session' } }
    assert.equal(promptFn({ agent: otherSession }), '')
    assert.equal((await invokeHttp(mock.routes, 'POST', '/aimlab/mode', {
      sessionId: otherSession.session.id, enabled: true,
    })).statusCode, 200)
    assert.match(promptFn({ agent: otherSession }), /当前会话作业: 运行\/排队=0/)
    const globalJobs = (await invokeHttp(mock.routes, 'GET', '/aimlab/jobs')).json().jobs as { id: string }[]
    assert.ok(globalJobs.some((job) => job.id === submitted.job.id))
    await jobTool.execute({
      action: 'control',
      jobId: submitted.job.id,
      controlAction: 'cancel',
    }, { callId: 'call3', name: 'aimlab_job', arguments: {}, agent, signal: new AbortController().signal })

    // Delete terminal job via HTTP POST /aimlab/jobs/delete -> cleanly removed, 0 pending stops
    const delTerminal = await invokeHttp(mock.routes, 'POST', '/aimlab/jobs/delete', { jobId: submitted.job.id })
    assert.equal(delTerminal.statusCode, 200)
    const delTerminalJson = delTerminal.json()
    assert.equal(delTerminalJson.deleted, true)
    assert.equal(delTerminalJson.wasActive, false)
    assert.equal(delTerminalJson.backgroundStopQueued, false)

    // Submit a second job and delete it while active via aimlab_job(action="delete") tool
    const submitted2 = (await jobTool.execute({
      action: 'submit',
      kind: 'custom',
      title: 'Sleep Job To Delete',
      resourceId: 'local',
      command: 'echo AIMLAB_DEL_TEST',
    }, { callId: 'call4', name: 'aimlab_job', arguments: {}, agent, signal: new AbortController().signal })) as { job: any }
    const toolDel = (await jobTool.execute({
      action: 'delete',
      jobId: submitted2.job.id,
    }, { callId: 'call5', name: 'aimlab_job', arguments: {}, agent, signal: new AbortController().signal })) as { deleted: boolean; wasActive: boolean; backgroundStopQueued: boolean }
    assert.equal(toolDel.deleted, true)
    assert.equal(toolDel.wasActive, true)
    assert.equal(toolDel.backgroundStopQueued, true)

    const bootAfterDel = (await invokeHttp(mock.routes, 'GET', '/aimlab/bootstrap?sessionId=sess-demo')).json()
    assert.ok(!bootAfterDel.jobs.some((j: any) => j.id === submitted2.job.id))
  } finally {
    mock.dispose()
    if (prevDataDir === undefined) delete process.env.AIMLAB_DATA_DIR
    else process.env.AIMLAB_DATA_DIR = prevDataDir
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function loadClientFixture(mockReact: unknown) {
  const clientPath = resolve('dist/client/client.js')
  const code = readFileSync(clientPath, 'utf8')

  const plugins: Array<{
    id: string
    factory: (hostRequire: (id: string) => unknown) => { apply: (ctx: unknown) => void }
  }> = []
  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(entry: typeof plugins[number]) { plugins.push(entry) },
      },
    },
    globalThis: {},
    self: {},
    navigator: { userAgent: 'Mozilla/5.0', platform: 'Win32' },
  }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox.window

  vm.runInNewContext(code, sandbox)
  const [loadedPlugin] = plugins
  assert.ok(loadedPlugin, 'Client bundle did not register with __ModuleLoader__.load')
  assert.equal(loadedPlugin.id, 'aimatterlab')

  const mod = loadedPlugin.factory((id: string) => {
    if (id === 'react') return mockReact
    throw new Error(`Unexpected hostRequire(${id})`)
  })

  const registeredSlots: Array<{ name: string; id?: string; key?: string; label?: string; component: (props: any) => any }> = []
  mod.apply({
    slots: {
      inject(_name: string, fn: () => () => void) {
        return fn() ?? (() => {})
      },
      register(opts: { name: string; id?: string; key?: string; label?: string | (() => string) }, component: (props: any) => any) {
        registeredSlots.push({
          name: opts.name,
          id: opts.id,
          key: opts.key,
          label: typeof opts.label === 'function' ? opts.label() : opts.label,
          component,
        })
        return () => {}
      },
    },
  })
  return { code, sandbox, registeredSlots }
}

test('Built client bundle registers DSH UI slots and scopes parameter drafts to their workflow', async () => {

  const hookStates: unknown[] = []
  let hookIndex = 0
  const startupEffects: Array<() => void> = []
  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (...args: unknown[]) => args,
    useState: (v: unknown) => {
      const index = hookIndex++
      if (!(index in hookStates)) hookStates[index] = typeof v === 'function' ? (v as () => unknown)() : v
      return [hookStates[index], (next: unknown) => {
        hookStates[index] = typeof next === 'function' ? next(hookStates[index]) : next
      }]
    },
    useEffect: (fn: () => void) => { startupEffects.push(fn) },
    useMemo: (f: () => unknown) => f(),
    useRef: (v: unknown) => ({ current: v }),
    useCallback: (f: unknown) => f,
  }
  const { code, sandbox, registeredSlots } = loadClientFixture(mockReact)

  const sidebarSlot = registeredSlots.find((s) => s.name === 'sidebar.panellist' && s.id === 'aimatterlab' && s.label === 'AIMatterLab')
  assert.ok(sidebarSlot)
  const iconTree = sidebarSlot.component({ size: 16 })
  // AimlabSidebarIcon renders AimlabLogoIcon -> ['svg', { width: 16, ... }, ...]
  const renderedSvg = typeof iconTree[0] === 'function' ? iconTree[0](iconTree[1]) : iconTree
  assert.equal(renderedSvg[0], 'svg')
  assert.match(JSON.stringify(renderedSvg), /#8468BE/)
  assert.doesNotMatch(JSON.stringify(renderedSvg), /AIMatterLab/)

  assert.match(code, /:root/)
  assert.match(code, /--dsw-alias-border-l2/)
  assert.match(code, /--aml-font-size/)
  assert.match(code, /--aml-mono-font-size/)
  assert.match(code, /\.aml-center-page/)
  assert.match(code, /\.aml-composer-disclosure\s*\{\s*display:\s*none;/)

  assert.ok(registeredSlots.some((s) => s.name === 'main' && s.key === 'aimatterlab'))
  assert.ok(registeredSlots.some((s) => s.name === 'plugins.bundle.config' && s.key === 'aimatterlab'))
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.input.left' && s.id === 'aimlab-quick-pill'))
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.input.dock' && s.id === 'aimlab-composer-disclosure'))
  const flowSlot = registeredSlots.find((s) => s.name === 'conversation.view' && s.id === 'aimlab-flow')
  assert.equal(flowSlot?.label, '流程')
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.view' && s.id === 'aimlab-jobs' && s.label === '作业'))
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.view' && s.id === 'aimlab-connections' && s.label === '连接'))

  const workflows = ['one', 'two'].map((id) => ({
    id, title: id, sessionId: 'draft-session', revision: 1, updatedAt: '2026-12-11', edges: [], annotations: [],
    nodes: [{ id: 'shared', label: id, params: [{ key: 'steps', label: 'Steps', type: 'number', value: 1, tier: 1 }], concreteFiles: [] }],
  }))
  const saved: unknown[] = []
  sandbox.AbortController = AbortController
  sandbox.fetch = async (url: string, init: RequestInit) => {
    if (url === '/aimlab/workflows/params') {
      saved.push(JSON.parse(String(init.body)))
      return Response.json({})
    }
    assert.equal(url, '/aimlab/bootstrap?sessionId=draft-session')
    return Response.json({ settings: {}, skills: [], customTools: [], resources: [], sshStatuses: [], workflows, jobs: [], terminals: [] })
  }
  const renderFlow = () => {
    hookIndex = 0
    const wrapped = flowSlot!.component({ ctx: {}, sessionId: 'draft-session', viewKey: 'flow' })
    const flow = wrapped[2] as [(props: unknown) => unknown, unknown]
    return flow[0](flow[1])
  }
  function findProps(tree: unknown, matches: (type: unknown, props: Record<string, any>) => boolean): Record<string, any> | undefined {
    if (!Array.isArray(tree)) return undefined
    const [type, props, ...children] = tree
    if (props && typeof props === 'object' && matches(type, props)) return props
    for (const child of typeof type === 'function' || typeof type === 'string' || typeof type === 'symbol' ? children : tree) {
      const found = findProps(child, matches)
      if (found) return found
    }
    return undefined
  }
  const nodePanel = (tree: unknown) => {
    const panel = findProps(tree, (_type, props) => typeof props.onDraftChange === 'function')
    assert.ok(panel)
    return panel
  }
  renderFlow()
  for (const effect of startupEffects.splice(0)) effect()
  await setImmediate()
  const firstWorkflow = renderFlow()
  nodePanel(firstWorkflow).onDraftChange('steps', 99)
  const selector = findProps(firstWorkflow, (type, props) => type === 'select' && props.value === 'one')
  assert.ok(selector)
  selector.onChange({ target: { value: 'two' } })
  const otherWorkflow = renderFlow()
  assert.equal(nodePanel(otherWorkflow).drafts.steps, undefined)
  nodePanel(otherWorkflow).onSaveParams()
  assert.deepEqual(saved, [])
  nodePanel(otherWorkflow).onDraftChange('steps', 2)
  nodePanel(renderFlow()).onSaveParams()
  await setImmediate()
  assert.deepEqual(saved, [{ workflowId: 'two', nodeId: 'shared', updates: { steps: 2 } }])
  selector.onChange({ target: { value: 'one' } })
  assert.equal(nodePanel(renderFlow()).drafts.steps, 99)
})

test('Built composer has one mode switch and reacts only to the current session', async () => {
  type FixtureEffect = { deps?: readonly unknown[]; dispose?: () => void }
  const values: unknown[] = []
  const effects = new Map<number, FixtureEffect>()
  const pendingEffects: Array<() => void> = []
  let hookIndex = 0
  let componentKey: unknown

  const useFixtureValue = (initial: () => unknown) => {
    const index = hookIndex++
    if (!(index in values)) values[index] = initial()
    return index
  }
  const unmount = () => {
    for (const { dispose } of effects.values()) dispose?.()
    values.length = 0
    effects.clear()
    pendingEffects.length = 0
  }
  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (...args: unknown[]) => args,
    useState: (initial: unknown) => {
      const index = useFixtureValue(() => typeof initial === 'function' ? initial() : initial)
      return [values[index], (next: unknown) => {
        values[index] = typeof next === 'function' ? next(values[index]) : next
      }]
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = hookIndex++
      const previous = effects.get(index)
      if (deps && previous?.deps?.length === deps.length && deps.every((dep, i) => Object.is(dep, previous.deps![i]))) return
      pendingEffects.push(() => {
        previous?.dispose?.()
        effects.set(index, { deps, dispose: effect() || undefined })
      })
    },
    useMemo: (read: () => unknown) => read(),
    useRef: (initial: unknown) => values[useFixtureValue(() => ({ current: initial }))],
    useCallback: (callback: unknown) => callback,
    useId: () => `fixture-control-${useFixtureValue(() => undefined)}`,
  }
  const { sandbox, registeredSlots } = loadClientFixture(mockReact)
  const leftSlots = registeredSlots.filter(({ name }) => name === 'conversation.input.left')
  assert.deepEqual(leftSlots.map(({ id }) => id), ['aimlab-quick-pill'])
  assert.ok(registeredSlots.some(({ name, id }) => name === 'conversation.view' && id === 'aimlab-jobs'))
  assert.ok(registeredSlots.some(({ name, id }) => name === 'conversation.view' && id === 'aimlab-connections'))
  const [pillSlot] = leftSlots

  let stream: FixtureEventSource | undefined
  class FixtureEventSource {
    static readonly OPEN = 1
    readonly readyState = FixtureEventSource.OPEN
    onmessage?: (message: { data: string }) => void
    onerror?: () => void
    constructor(url: string) {
      assert.equal(url, '/aimlab/events')
      stream = this
    }
    close() {}
  }
  const modes = new Map<string, boolean>()
  const writes: Array<{ sessionId: string; enabled: boolean }> = []
  const reads: string[] = []
  const workflows = new Map<string, { id: string; sessionId: string; createdAt: string; updatedAt: string }>()
  const jobs = new Map<string, ReturnType<typeof makeJob>>()
  let releaseFirstSnapshot: (() => void) | undefined
  let eventSequence = 0
  const stamp = '2026-12-11T10:00:00.000Z'
  function makeJob(id: string, status: 'queued' | 'running' | 'failed' | 'completed', sessionId = 'round-one') {
    return {
      id, status, sessionId, workflowId: `workflow-${sessionId}`, kind: 'workflow', submittedAt: stamp,
      nodes: [{ status, resourceId: 'local' }],
    }
  }
  const broadcast = (event: Record<string, unknown>) => {
    assert.ok(stream?.onmessage, 'The composer must listen to the normal event stream')
    stream.onmessage({ data: JSON.stringify({ ...event, eventSequence: ++eventSequence }) })
  }
  Object.assign(sandbox, {
    AbortController, AbortSignal, EventSource: FixtureEventSource, setTimeout, clearTimeout,
    fetch: async (url: string, init: RequestInit = {}) => {
      const endpoint = new URL(url, 'https://fixture.invalid')
      if (endpoint.pathname === '/aimlab/mode' && init.method === 'POST') {
        const write = JSON.parse(String(init.body)) as { sessionId: string; enabled: boolean }
        writes.push(write)
        modes.set(write.sessionId, write.enabled)
        if (!write.enabled) throw new Error('Fixture write committed but response was lost')
        if (stream?.onmessage) broadcast({ type: 'mode.updated', ...write })
        return Response.json({ enabled: write.enabled })
      }
      const sessionId = endpoint.searchParams.get('sessionId')
      assert.ok(sessionId, 'Composer GET requests need the host-provided session ID')
      if (endpoint.pathname === '/aimlab/mode') {
        reads.push(sessionId)
        return Response.json({ enabled: modes.get(sessionId) ?? false })
      }
      assert.equal(endpoint.pathname, '/aimlab/activity')
      const snapshot = {
        workflows: [...workflows.values()].filter((workflow) => workflow.sessionId === sessionId),
        jobs: [...jobs.values()].filter((job) => job.sessionId === sessionId),
        eventSequence,
      }
      if (!releaseFirstSnapshot && sessionId === 'round-one') {
        await new Promise<void>((release) => { releaseFirstSnapshot = release })
      }
      return Response.json(snapshot)
    },
  })

  function renderPill(sessionId: string) {
    hookIndex = 0
    let tree = pillSlot.component({ sessionId })
    while (Array.isArray(tree) && typeof tree[0] === 'function') {
      const [Component, props] = tree
      if (props?.key !== componentKey) {
        unmount()
        componentKey = props?.key
        hookIndex = 0
      }
      tree = Component(props)
    }
    for (const run of pendingEffects.splice(0)) run()
    const buttons: Array<[Record<string, any>, ...unknown[]]> = []
    function collect(node: unknown) {
      if (!Array.isArray(node)) return
      if (node[0] === 'button') buttons.push(node.slice(1) as [Record<string, unknown>, ...unknown[]])
      const children = ['string', 'symbol', 'function'].includes(typeof node[0]) ? node.slice(2) : node
      for (const child of children) collect(child)
    }
    collect(tree)
    assert.equal(buttons.length, 1, 'The bottom slot must not add Connections or Jobs shortcuts')
    const [[props, ...label]] = buttons
    const includesLabel = (node: unknown): boolean => node === 'AIMatterLab' || (Array.isArray(node) && node.some(includesLabel))
    assert.ok(includesLabel(label))
    assert.match(String(props.className), /\baml-mode-pill\b/)
    return props
  }
  async function assertState(state: string, pressed: boolean, sessionId = 'round-one') {
    renderPill(sessionId)
    await setImmediate()
    renderPill(sessionId)
    await setImmediate()
    const button = renderPill(sessionId)
    assert.equal(button['data-state'], state)
    assert.equal(button['aria-pressed'], pressed)
    return button
  }

  try {
    const disabled = await assertState('off', false)
    disabled.onClick()
    await assertState('enabled', true)

    const workflow = { id: 'workflow-round-one', sessionId: 'round-one', createdAt: stamp, updatedAt: stamp }
    workflows.set(workflow.id, workflow)
    broadcast({ type: 'workflow.updated', workflow })
    await assertState('ready', true)
    assert.ok(releaseFirstSnapshot)
    releaseFirstSnapshot()
    await assertState('ready', true)

    for (const [status, state] of [['queued', 'ready'], ['running', 'running'], ['completed', 'completed']] as const) {
      const job = makeJob('execution', status)
      jobs.set(job.id, job)
      broadcast({ type: 'job.updated', job })
      await assertState(state, true)
    }
    broadcast({ type: 'job.updated', job: makeJob('foreign-execution', 'failed', 'round-two') })
    await assertState('completed', true)

    const failed = makeJob('failed-execution', 'failed')
    jobs.set(failed.id, failed)
    broadcast({ type: 'job.updated', job: failed })
    await assertState('exception', true)

    assert.equal(renderPill('round-two')['data-state'], 'off', 'Switching sessions must not flash the old session color')
    await assertState('off', false, 'round-two')
    assert.ok(reads.includes('round-two'))
    await assertState('exception', true)
    jobs.delete(failed.id)
    broadcast({ type: 'job.deleted', jobId: failed.id })
    const active = await assertState('completed', true)
    const readCountBeforeOff = reads.length
    active.onClick()
    await assertState('off', false)
    assert.deepEqual(reads.slice(readCountBeforeOff), ['round-one'])
    assert.deepEqual(writes, [
      { sessionId: 'round-one', enabled: true },
      { sessionId: 'round-one', enabled: false },
    ])
  } finally {
    releaseFirstSnapshot?.()
    unmount()
  }
})
