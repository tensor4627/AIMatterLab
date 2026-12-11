import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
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
import { StateDatabase } from '../src/storage/db.ts'

function createMockContext({ withConnection = true } = {}) {
  const commands = new Map<string, DshCommandDefinition>()
  const tools = new Map<string, DshToolDefinition>()
  const skillFactories: Array<() => DshSkillProvider> = []
  const routes: Array<{ kind: string; path: string; handler: (req: any, res: any) => Promise<void> | void }> = []
  const promptContexts: Parameters<NonNullable<DshPluginContext['systemPrompt']>['context']>[0][] = []
  const disposeCallbacks: Array<() => void> = []
  let authRejection: 401 | 403 | undefined
  let principalKind = 'owner'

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
      context(def) {
        promptContexts.push(def)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    connection: withConnection ? {
      requestRejection: () => authRejection,
      admit: () => authRejection === undefined
        ? { peer: { principal: { kind: principalKind } } }
        : { rejection: authRejection },
    } : undefined,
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
    promptContexts,
    setAuthRejection: (code?: 401 | 403) => { authRejection = code },
    setPrincipalKind: (kind: string) => { principalKind = kind },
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

test('Session mode is owner-only, off by default, and refreshes guidance per session', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aml-mode-'))
  const prevDataDir = process.env.AIMLAB_DATA_DIR
  process.env.AIMLAB_DATA_DIR = tmpDir
  const request = (mock: ReturnType<typeof createMockContext>, method: string, sessionId: string, enabled?: unknown) =>
    method === 'GET'
      ? invokeHttp(mock.routes, method, `/aimlab/mode?sessionId=${encodeURIComponent(sessionId)}`)
      : invokeHttp(mock.routes, method, '/aimlab/mode', { sessionId, enabled })
  const assembleFor = (sessionId: string) => ({ agent: { id: sessionId, session: { id: sessionId, header: { id: sessionId } } } })
  const sessionA = 'test-session-A'
  const sessionB = 'test-session-B'

  const mock = createMockContext()
  const reloaded = createMockContext()
  const noConnection = createMockContext({ withConnection: false })
  try {
    applyHost(noConnection.ctx)
    assert.deepEqual(noConnection.routes, [], 'must not mount HTTP routes without Connection')
    noConnection.dispose()

    applyHost(mock.ctx)
    const [context] = mock.promptContexts
    assert.equal(context.name, 'aimatterlab-context')
    assert.equal(context.required, true, 'must survive host suppression of optional runtime context')
    assert.equal(context.interpolate, false)
    assert.equal(context.text({}), '')
    assert.equal(context.text(assembleFor(sessionA)), '')
    const initial = await request(mock, 'GET', sessionA)
    assert.equal(initial.statusCode, 200)
    assert.equal(initial.headers['cache-control'], 'no-store')
    assert.deepEqual(initial.json(), { enabled: false })

    for (const code of [401, 403] as const) {
      mock.setAuthRejection(code)
      assert.equal((await request(mock, 'GET', sessionA)).statusCode, code)
      assert.equal((await request(mock, 'POST', sessionA, true)).statusCode, code)
    }
    mock.setAuthRejection(undefined)
    mock.setPrincipalKind('viewer')
    assert.equal((await request(mock, 'GET', sessionA)).statusCode, 403)
    assert.equal((await request(mock, 'POST', sessionA, true)).statusCode, 403)
    mock.setPrincipalKind('owner')
    assert.deepEqual((await request(mock, 'GET', sessionA)).json(), { enabled: false })

    const enable = await request(mock, 'POST', sessionA, true)
    assert.equal(enable.statusCode, 200)
    assert.deepEqual(enable.json(), { enabled: true })
    assert.deepEqual((await request(mock, 'GET', sessionA)).json(), { enabled: true })
    const enabledText = context.text(assembleFor(sessionA))
    for (const expected of ['SPEC.md', 'docs/DEVELOPMENT.md', '严禁生造', '不输出防御性声明', '当前运行态摘要']) {
      assert.ok(enabledText.includes(expected), `Missing runtime guidance: ${expected}`)
    }
    assert.equal(context.text(assembleFor(sessionB)), '')
    assert.deepEqual((await request(mock, 'GET', sessionB)).json(), { enabled: false })
    assert.equal((await request(mock, 'POST', sessionA, 'false')).statusCode, 400)
    assert.equal((await request(mock, 'POST', sessionA)).statusCode, 400)
    assert.equal((await request(mock, 'POST', ' ', true)).statusCode, 400)
    assert.equal((await request(mock, 'GET', '\0')).statusCode, 400)
    assert.equal((await invokeHttp(mock.routes, 'GET', '/aimlab/mode')).statusCode, 400)

    mock.dispose()
    applyHost(reloaded.ctx)
    assert.deepEqual((await request(reloaded, 'GET', sessionA)).json(), { enabled: true })
    assert.deepEqual((await request(reloaded, 'POST', sessionB, true)).json(), { enabled: true })
    assert.deepEqual((await request(reloaded, 'POST', sessionA, false)).json(), { enabled: false })
    const [reloadedContext] = reloaded.promptContexts
    assert.equal(reloadedContext.text(assembleFor(sessionA)), '')
    assert.match(reloadedContext.text(assembleFor(sessionB)), /当前运行态摘要/)
    assert.deepEqual((await request(reloaded, 'GET', sessionA)).json(), { enabled: false })
    assert.deepEqual([...reloaded.tools.keys()], ['aimlab_workflow', 'aimlab_job', 'aimlab_ssh'])
    assert.equal(reloaded.commands.has('aimlab'), true)
  } finally {
    noConnection.dispose()
    mock.dispose()
    reloaded.dispose()
    if (prevDataDir === undefined) delete process.env.AIMLAB_DATA_DIR
    else process.env.AIMLAB_DATA_DIR = prevDataDir
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('GET /aimlab/jobs optionally filters by session without narrowing the global list', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aml-jobs-api-'))
  const prevDataDir = process.env.AIMLAB_DATA_DIR
  process.env.AIMLAB_DATA_DIR = tmpDir
  const mock = createMockContext()
  try {
    const db = new StateDatabase(tmpDir)
    const now = '2026-12-11T00:00:00.000Z'
    try {
      for (const sessionId of ['job-session-A', 'job-session-B']) {
        db.upsertJob({
          id: `job-in-${sessionId}`, attemptId: `attempt-${sessionId}`, sessionId, kind: 'single',
          title: `Job in ${sessionId}`, resourceId: 'local', scheduler: 'direct', status: 'completed',
          localDir: tmpDir, nodes: [], submittedAt: now, updatedAt: now, lastObservedAt: now,
          needsAttention: false, errorHandled: false, lastViewedAt: null,
        })
      }
    } finally {
      db.close()
    }
    applyHost(mock.ctx)
    const global = await invokeHttp(mock.routes, 'GET', '/aimlab/jobs')
    assert.equal(global.statusCode, 200)
    assert.deepEqual(global.json().jobs.map((j: { sessionId: string }) => j.sessionId).sort(), ['job-session-A', 'job-session-B'])
    const scoped = await invokeHttp(mock.routes, 'GET', '/aimlab/jobs?sessionId=job-session-A')
    assert.equal(scoped.statusCode, 200)
    assert.deepEqual(scoped.json().jobs.map((j: { sessionId: string }) => j.sessionId), ['job-session-A'])
    assert.equal(global.json().sshStatuses, undefined)
    assert.deepEqual(scoped.json().sshStatuses.map(({ resourceId, state }: { resourceId: string; state: string }) => ({ resourceId, state })), [{ resourceId: 'local', state: 'connected' }])
    assert.deepEqual((await invokeHttp(mock.routes, 'GET', '/aimlab/jobs?sessionId=other')).json(), { jobs: [], sshStatuses: [] })
    assert.equal((await invokeHttp(mock.routes, 'GET', '/aimlab/jobs?sessionId=')).statusCode, 400)
  } finally {
    mock.dispose()
    if (prevDataDir === undefined) delete process.env.AIMLAB_DATA_DIR
    else process.env.AIMLAB_DATA_DIR = prevDataDir
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('Host plugin registers /aimlab, 7 scientific skills, 3 tools, and authenticated HTTP+SSE routes', async () => {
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
    assert.equal(mock.promptContexts.length, 1)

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

    // Existing workflow/SSH/job tools remain callable in a mode-off session.
    assert.equal(mock.promptContexts[0].text({ agent }), '')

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

test('Built client bundle loads in window.__ModuleLoader__ and registers all DSH UI slots', () => {
  const clientPath = resolve('dist/client/client.js')
  const code = readFileSync(clientPath, 'utf8')

  let loadedPlugin: { id: string; factory: (hostRequire: (id: string) => unknown) => { apply: (ctx: any) => void } } | null = null
  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(entry: any) { loadedPlugin = entry },
      },
    },
    globalThis: {},
    self: {},
    navigator: { userAgent: 'Mozilla/5.0', platform: 'Win32' },
  }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox.window

  vm.runInNewContext(code, sandbox)
  assert.ok(loadedPlugin, 'Client bundle did not register with __ModuleLoader__.load')
  assert.equal((loadedPlugin as any).id, 'aimatterlab')

  const mockReact = {
    Fragment: Symbol('Fragment'),
    createElement: (...args: unknown[]) => args,
    useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => {}],
    useEffect: () => {},
    useMemo: (f: () => unknown) => f(),
    useRef: (v: unknown) => ({ current: v }),
    useCallback: (f: unknown) => f,
  }
  const mod = (loadedPlugin as any).factory((id: string) => {
    if (id === 'react') return mockReact
    throw new Error(`Unexpected hostRequire(${id})`)
  })

  const registeredSlots: Array<{ name: string; id?: string; key?: string; label?: string; locale?: string; component?: any }> = []
  const registeredLocales = new Set<string>()
  const disposers: Array<() => void> = []
  mod.apply({
    locale: {
      register(namespace: string) {
        registeredLocales.add(namespace)
        return () => registeredLocales.delete(namespace)
      },
    },
    slots: {
      inject(_name: string, fn: () => () => void) {
        const d = fn()
        if (d) disposers.push(d)
        return () => {}
      },
      register(opts: any, component: any) {
        registeredSlots.push({
          name: opts.name,
          id: opts.id,
          key: opts.key,
          label: typeof opts.label === 'function' ? opts.label() : opts.label,
          locale: opts.locale,
          component,
        })
        return () => {}
      },
    },
  })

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
  const pillSlot = registeredSlots.find((s) => s.name === 'conversation.input.left' && s.id === 'aimlab-quick-pill')
  assert.ok(pillSlot?.locale && registeredLocales.has(pillSlot.locale))
  assert.equal(pillSlot.component({}), null)
  const pillTree = pillSlot.component({ sessionId: 'pill-session' })
  assert.equal(pillTree[1].sessionId, 'pill-session')
  assert.equal(pillTree[1].key, 'pill-session')
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.input.dock' && s.id === 'aimlab-composer-disclosure'))
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.view' && s.id === 'aimlab-flow' && s.label === '流程'))
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.view' && s.id === 'aimlab-jobs' && s.label === '作业'))
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.view' && s.id === 'aimlab-connections' && s.label === '连接'))
})
