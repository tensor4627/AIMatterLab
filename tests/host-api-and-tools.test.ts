import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { invokeHttp, type HttpRoute } from './host-http.ts'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'
import type {
  DshCommandDefinition,
  DshPluginContext,
  DshSkillProvider,
  DshToolDefinition,
} from '../src/host/dsh-types.ts'
import { apply as applyHost } from '../src/host/index.ts'
import { registerAimlabTools } from '../src/host/tools.ts'
import { JobService, type SubmitJobInput } from '../src/jobs/service.ts'
import type { ResourceRecord } from '../src/shared/types.ts'
import { SshManager } from '../src/ssh/transport.ts'
import { AIMLAB_CSS } from '../src/client/styles.ts'
import { DEFAULT_SETTINGS, StateDatabase } from '../src/storage/db.ts'

function createMockContext() {
  const commands = new Map<string, DshCommandDefinition>()
  const tools = new Map<string, DshToolDefinition>()
  const skillProviders: DshSkillProvider[] = []
  let catalogRevision = 0
  const activations = new Map<string, (agent?: { session: { id: string } }) => boolean>()
  const routes: HttpRoute[] = []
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
        skillProviders.push(factory({ invalidate() { catalogRevision++ } }))
        return () => {}
      },
    },
    tools: {
      register(def, options) {
        tools.set(def.name, def)
        activations.set(def.name, (agent) => options.when({ agent }))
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
    skillProviders,
    catalogRevision: () => catalogRevision,
    activeTools: (agent?: { session: { id: string } }) => [...tools.keys()].filter((name) => activations.get(name)!(agent)),
    routes,
    promptSections,
    setAuthRejection: (code?: 401 | 403) => { authRejection = code },
    dispose: () => { for (const fn of disposeCallbacks) fn() },
  }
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

test('Curve preview skips gaps for keyboard and pointer readouts and reports only observed spacing', async (t) => {
  let chart: any[] = []
  const { sandbox, renderView, render, unmount } = loadClientFixture((...args) => {
    if (args[1]?.points) chart = args
    return args
  })
  t.after(unmount)
  const job = { id: 'job', status: 'completed', nodes: [{ nodeId: 'n', label: 'Test', status: 'completed' }] }
  sandbox.fetch = async (url: string) => {
    if (url.startsWith('/aimlab/bootstrap')) return bootstrapView({ jobs: [job] })
    if (url.startsWith('/aimlab/jobs/plot')) return Response.json({
      fileName: 'data.csv', columns: ['step', 'K'], points: [[1, 300], [2], [3, 301]],
    })
    return Response.json({ files: ['data.csv'] })
  }
  const view = () => renderView('jobs')
  view()
  await setImmediate()
  view()
  await setImmediate()
  button(view(), '预览曲线').onClick()
  await setImmediate()
  view()
  const preview = render(chart)
  assert.match(JSON.stringify(preview), /1 个缺失点/)
  assert.equal(findProps(preview, (type) => type === 'path')!.d.match(/M/g).length, 2)
  const slider = () => findProps(render(chart), (_, p) => p.role === 'slider')!
  assert.equal(slider()['aria-valuemax'], 2)
  for (const [key, reading] of [
    ['Home', 'step 1，K 300'], ['ArrowRight', 'step 3，K 301'],
    ['ArrowLeft', 'step 1，K 300'], ['End', 'step 3，K 301'],
  ]) {
    slider().onKeyDown({ key, preventDefault() {}, stopPropagation() {} })
    assert.equal(slider()['aria-valuetext'], reading)
  }
  slider().onPointerMove({
    currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 50, width: 260, height: 120 }) },
    clientX: 104, clientY: 164,
  })
  assert.equal(slider()['aria-valuetext'], 'step 1，K 300')
  const spacing = (xs: number[]) => JSON.stringify(render([chart[0], { ...chart[1], points: xs.map((x) => [x, 300]) }]))
  assert.match(spacing([0, 0.1, 0.2, 0.3]), /预览点间隔 Δstep = 0\.1/)
  assert.match(spacing([1, 4, 5]), /间隔不等/)
  const single = render([chart[0], { ...chart[1], columns: ['K'], points: [[300], [300]] }])
  assert.match(JSON.stringify(single), /采样序号\s+1 – 2/)
  assert.match(JSON.stringify(single), /原始间隔未知/)
  assert.doesNotMatch(JSON.stringify(single), /NaN/)
})

test('Science workspace filters skill and template cards by normalized terms and category, then resets', async (t) => {
  let catalog: any[] = []
  const { sandbox, registeredSlots, render, unmount } = loadClientFixture((...args) => {
    if (args[1]?.skills && args[1]?.customTools) catalog = args
    return args
  })
  t.after(unmount)
  sandbox.fetch = async () => bootstrapView({
    skills: [
      { name: 'GPUMD', description: '分子动力学' },
      { name: 'HPC', description: 'GPU 队列', source: 'user', kind: 'cluster' },
    ],
    customTools: [{ id: 'md-device', name: 'MD Device', description: 'GPU 模拟', category: 'md' }],
  })
  const main = registeredSlots.find((s) => s.name === 'main' && s.key === 'aimatterlab')!
  const center = () => render([main.component, { ctx: {} }])
  center()
  await setImmediate()
  assert.equal(findProps(center(), (_, p) => p.className === 'aml-font-preview'), undefined)
  assert.equal(button(center(), '科学手册与工具模板')['aria-pressed'], true)
  button(center(), '科学手册与工具模板').onClick()
  center()
  unmount() // The hook fixture models one mounted component at a time.
  const view = () => render(catalog)
  const change = (type: string, value: string) => findProps(view(), (tag) => tag === type)!.onChange({ target: { value } })
  const names = () => {
    const cards = view()
    return ['GPUMD', 'HPC', 'MD Device'].filter((name) =>
      findProps(cards, (_, p, title) => p.className === 'aml-card-head' && title?.[2] === name))
  }
  assert.deepEqual(names(), ['GPUMD', 'HPC', 'MD Device'])
  change('input', ' ＧＰＵ  md ')
  assert.deepEqual(names(), ['GPUMD', 'MD Device'])
  change('select', '分子动力学模板')
  assert.deepEqual(names(), ['MD Device'])
  change('select', '集群手册')
  assert.match(JSON.stringify(view()), /没有匹配项/)
  change('input', '队列')
  assert.deepEqual(names(), ['HPC'])
  button(view(), '重置筛选').onClick()
  assert.deepEqual(names(), ['GPUMD', 'HPC', 'MD Device'])
})

test('Science settings load through the native panel, validate drafts and serialize independent writes', async (t) => {
  const { sandbox, registeredSlots, render, unmount, emit } = loadClientFixture()
  t.after(unmount)
  const slot = registeredSlots.find((s) => s.name === 'settings.section' && s.id === 'aimatterlab')!
  const view = () => render([slot.component, {}])
  const interval = () => findProps(view(), (type, props) => type === 'input' && props.type === 'number')!
  const notification = () => findProps(view(), (type, props) => type === 'input' && props.type === 'checkbox')!
  const saved: unknown[] = []
  let allowSave!: () => void
  const gate = new Promise<void>((resolve) => { allowSave = resolve })
  const settings = { ...DEFAULT_SETTINGS, logTailLines: 248 }
  let failWrite = false
  sandbox.fetch = async (url: string, init: RequestInit) => {
    if (url === '/aimlab/bootstrap') return bootstrapView({
      settings, resources: [{ id: 'local', name: '本地' }, { id: 'ssh', name: '集群' }],
    })
    assert.equal(url, '/aimlab/settings')
    assert.equal(init.method, 'POST')
    const patch = JSON.parse(String(init.body))
    saved.push(patch)
    if (saved.length === 1) await gate
    if (failWrite) return Response.json({ error: '写入失败' }, { status: 500 })
    return Response.json({ settings: Object.assign(settings, patch) })
  }
  view()
  await setImmediate()
  assert.ok(findProps(view(), (_, p) => p.className === 'aml-font-preview'))
  assert.ok(findProps(view(), (type, p) => type === 'option' && p.value === 248))
  for (const value of ['', '4', '8.5', '3601']) {
    interval().onChange({ target: { value } })
    interval().onBlur()
    assert.equal(interval()['aria-invalid'], true)
  }
  interval().onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  assert.equal(interval().value, '15')
  interval().onChange({ target: { value: '6' } })
  interval().onChange({ target: { value: '60' } })
  await setImmediate()
  assert.equal(saved.length, 0)
  interval().onKeyDown({ key: 'Enter', preventDefault() {}, currentTarget: { blur: interval().onBlur } })
  notification().onChange({ target: { checked: false } })
  await setImmediate()
  assert.deepEqual(saved, [{ pollIntervalSec: 60 }])
  assert.equal(notification().checked, false)
  assert.equal(notification().disabled, true)
  allowSave()
  await setImmediate()
  assert.deepEqual(saved, [{ pollIntervalSec: 60 }, { notifyOnJobDone: false }])
  assert.equal(interval().value, '60')
  assert.equal(notification().checked, false)
  assert.match(JSON.stringify(view()), /已保存/)
  failWrite = true
  notification().onChange({ target: { checked: true } })
  await setImmediate()
  assert.match(JSON.stringify(view()), /写入失败/)
  assert.equal(notification().checked, false)
  failWrite = false
  button(view(), '恢复默认样式').onClick()
  await setImmediate()
  assert.deepEqual(saved.at(-1), { uiFontSize: 13, terminalFontSize: 13, defaultFlowLayout: 'graph', logTailLines: 200 })
  assert.equal(notification().checked, false)
  emit({ type: 'settings.updated', settings: { ...settings, pollIntervalSec: 120 } })
  assert.equal(interval().value, '120')
})

test('Science settings offer retry after a failed bootstrap', async (t) => {
  const { sandbox, registeredSlots, render, unmount } = loadClientFixture()
  t.after(unmount)
  const slot = registeredSlots.find((s) => s.name === 'settings.section' && s.id === 'aimatterlab')!
  const view = () => render([slot.component, {}])
  sandbox.fetch = async () => Response.json({ error: '暂时无法读取' }, { status: 503 })
  view()
  await setImmediate()
  assert.match(JSON.stringify(view()), /暂时无法读取/)
  sandbox.fetch = async () => bootstrapView({ settings: DEFAULT_SETTINGS })
  button(view(), '重试').onClick()
  await setImmediate()
  assert.ok(findProps(view(), (_, p) => p['data-aml-settings'] === 'science'))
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
    isEnabled: () => true,
    skillsChanged: () => {},
  })
  t.after(unregister)
  const ssh = mock.tools.get('aimlab_ssh')
  assert.ok(ssh)
  const args = { action: 'status', resourceId: 'right' }
  const result = await ssh.execute(args, {
    callId: 'fixture-call', name: 'aimlab_ssh', arguments: args, signal: new AbortController().signal,
    agent: { id: 'a', session: { id: 'fixture', header: { id: 'fixture' } } },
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
    assert.equal((await invokeHttp(mock.routes, 'POST', '/aimlab/missing', [])).statusCode, 404)
    assert.equal((await invokeHttp(mock.routes, 'POST', '/aimlab/mode', [])).statusCode, 400)
    assert.ok(mock.commands.has('aimlab'))
    assert.deepEqual([...mock.tools.keys()], ['aimlab_workflow', 'aimlab_job', 'aimlab_ssh'])
    assert.equal(mock.skillProviders.length, 1)
    assert.equal(mock.promptSections.length, 1)

    const agent = { id: 'a1', session: { id: 'sess-demo', header: { id: 'sess-demo', cwd: wsDir } } }
    const view = { scope: agent }
    const promptFn = mock.promptSections[0].text as (ctx: { agent?: unknown; session?: { id: string } }) => string
    const skillProvider = mock.skillProviders[0]
    assert.equal(promptFn({ agent }), '')
    assert.deepEqual(mock.activeTools(agent), [])
    assert.deepEqual(await skillProvider.list(view), [])
    const modeRes = await invokeHttp(mock.routes, 'POST', '/aimlab/mode', { sessionId: 'sess-demo', enabled: true })
    assert.equal(modeRes.statusCode, 200)
    assert.deepEqual(modeRes.json(), { enabled: true })
    assert.equal(mock.catalogRevision(), 1)
    assert.deepEqual(mock.activeTools(agent), [...mock.tools.keys()])
    assert.deepEqual(mock.activeTools(), [])
    assert.deepEqual(await skillProvider.list(), [])
    const candidates = await skillProvider.list(view)
    assert.equal(candidates.length, 7)
    const gpumdSkill = await skillProvider.get(candidates.find((c) => c.name === 'gpumd')!, view)
    assert.ok(gpumdSkill)
    assert.match(gpumdSkill.content, /run\.in/)
    const onboardingSkill = await skillProvider.get(candidates.find((c) => c.name === 'aimlab-onboarding')!, view)
    assert.ok(onboardingSkill)
    for (const term of ['工具', '工具组', '计算流程', '作业', '计算资源', '作业面板', '计算流程图', '参数面板', 'SSH 连接', '堡垒机菜单模式', '确认登录（转交连接）']) {
      assert.ok(onboardingSkill.content.includes(term), `Missing spec term in onboarding skill: ${term}`)
    }

    // Verify /aimlab command
    const runCommand = (rawInput: string) => mock.commands.get('aimlab')!.handler({
      commandId: 'c1',
      agent: undefined,
      rawInput,
      signal: new AbortController().signal,
    })
    const help = await runCommand('help')
    assert.match(help.text!, /\/aimlab recover .*排队和运行.*待停止.*「作业」.*查询队列与退出记录/)
    assert.equal((await runCommand('recover')).kind, 'success')
    const cmdRes = await runCommand('status')
    assert.equal(cmdRes.kind, 'success')
    assert.match(cmdRes.text!, /AIMatterLab 就绪/)

    // Verify Agent workflow upsert -> concrete file -> HTTP bootstrap -> annotation -> params update
    const invokeTool = (tool: DshToolDefinition, args: unknown) =>
      tool.execute(args, { callId: 'fixture', name: tool.name, arguments: args, agent, signal: new AbortController().signal })
    const wfTool = mock.tools.get('aimlab_workflow')!
    const upserted = (await invokeTool(wfTool, {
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
    })) as { workflow: any }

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
    assert.equal(annRes.json().annotation.status, 'open')
    const markSent = (annotationId: string) => invokeHttp(mock.routes, 'POST', '/aimlab/workflows/annotation-sent', {
      workflowId: 'wf-demo', annotationId,
    })
    const sent = (await markSent(annRes.json().annotation.id)).json().workflow
    assert.equal(sent.annotations[0].status, 'sent')
    assert.equal(sent.revision, annRes.json().workflow.revision)
    const resolved = await invokeHttp(mock.routes, 'POST', '/aimlab/workflows/annotate', {
      workflowId: 'wf-demo', scope: 'workflow', text: 'Already resolved', status: 'resolved',
    })
    assert.equal((await markSent(resolved.json().annotation.id)).json().workflow.annotations[1].status, 'resolved')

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
    const staleDraft = await invokeHttp(mock.routes, 'POST', '/aimlab/workflows/params', {
      workflowId: 'wf-demo', nodeId: 'md1', updates: { steps: 9999 }, expectedValues: { steps: 1000 },
    })
    assert.equal(staleDraft.statusCode, 409)
    assert.equal(staleDraft.json().code, 'FILE_CONFLICT')
    assert.equal(readFileSync(concretePath, 'utf8'), 'run 4321\n')

    // DSH owns user instructions. Plugin hints only apply to opted-in calculation tasks.
    const promptText = promptFn({ session: agent.session })
    assert.equal(promptText, promptFn({ agent }))
    assert.match(promptText, /仅适用于本会话的计算任务/)
    assert.match(promptText, /沿用用户与项目已提供的路径、集群、队列、账户/)
    assert.match(promptText, /aimlab-core.*hpc-schedulers/)
    assert.match(promptText, /未知提交先核对/)
    assert.doesNotMatch(promptText, /唯一术语与知识来源|不输出防御性声明|AGENTS\.md|运行时 Agent 准则/)

    // Verify aimlab_ssh bind_env & aimlab_workflow save_tool/list_tools
    const sshTool = mock.tools.get('aimlab_ssh')!
    const statusOut = (await invokeTool(sshTool, { action: 'status' })) as { resources: Array<Record<string, unknown>> }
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
          await invokeTool(sshTool, { action: 'probe', resourceId: 'ssh-bastion-test' })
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
      assert.deepEqual(probes.mock.calls[0].arguments[1], { scope: 'basic' })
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
      const setTimeoutSeconds = (probeTimeoutSeconds: unknown) => invokeHttp(mock.routes, 'POST', '/aimlab/resources', {
        id: failingRes.id, probeTimeoutSeconds,
      })
      for (const invalid of [0, 601, 1.5, '60']) assert.equal((await setTimeoutSeconds(invalid)).statusCode, 400)
      const edited = (await setTimeoutSeconds(75)).json().resource
      assert.equal(edited.probeTimeoutSeconds, 75)
      assert.equal(edited.scheduler, 'slurm')
      assert.equal(edited.schedulerDefaults.partition, 'fixture')
      assert.equal((await setTimeoutSeconds(null)).json().resource.probeTimeoutSeconds, undefined)
      assert.equal(disconnect.mock.callCount(), 0)
      const setDefaults = (schedulerDefaults: object) => invokeHttp(mock.routes, 'POST', '/aimlab/resources', {
        id: failingRes.id, schedulerDefaults,
      })
      const custom = { qos: 'high', slurmOptions: { exclusive: true, 'site-option': 'a=b' } }
      assert.deepEqual((await setDefaults(custom)).json().resource.schedulerDefaults, custom)
      assert.equal((await setDefaults({ slurmOptions: { comment: 'bad' } })).statusCode, 400)
      assert.equal((await setDefaults({ qos: 'high\n#SBATCH --quiet' })).statusCode, 400)
      assert.equal(disconnect.mock.callCount(), 0)
      const newIdentity = { ...workspaceOnly, identityFile: '/fixture-key' }
      const newJump = { ...newIdentity, proxyJump: 'fixture-jump' }
      const block = t.mock.method(StateDatabase.prototype, 'listPendingJobStops', () => [{ resourceId: failingRes.id }])
      try {
        const remove = () => invokeHttp(mock.routes, 'POST', '/aimlab/resources/delete', { resourceId: failingRes.id })
        assert.match((await remove()).json().error, /停止请求/)
        assert.match((await patchResource(newJump)).json().error, /停止请求/)
        assert.equal((await setTimeoutSeconds(45)).statusCode, 200)
        assert.equal(disconnect.mock.callCount(), 0)
      } finally {
        block.mock.restore()
      }
      assert.equal((await patchResource(newIdentity)).statusCode, 200)
      assert.equal((await patchResource(newJump)).statusCode, 200)
      assert.equal((await patchResource({ ...newJump, preferWslControlMaster: false })).statusCode, 200)
      assert.equal(disconnect.mock.callCount(), 3)
    } finally {
      disconnect.mock.restore()
    }

    const bound = (await invokeTool(sshTool, {
      action: 'bind_env',
      resourceId: 'local',
      toolId: 'gpumd.md',
      executable: '/opt/gpumd/gpumd',
      envActivate: 'module load gpumd',
      verifiedStatus: 'passed',
    })) as { resource: any }
    assert.equal(bound.resource.toolEnvs['gpumd.md'].executable, '/opt/gpumd/gpumd')
    assert.equal(bound.resource.toolEnvs['gpumd.md'].verifiedStatus, 'passed')

    // Verify aimlab_ssh save_skill for cluster & tool persists reusable skills dynamically
    const savedClusterSkill = (await invokeTool(sshTool, {
      action: 'save_skill',
      kind: 'cluster',
      resourceId: 'local',
      skillName: 'cluster-nju-gpu',
      defaultPartition: 'a100',
      qos: 'high',
      slurmOptions: { constraint: 'a100' },
      account: 'chem-proj',
      cpus: 8, walltime: '02:00:00',
      gpus: 2,
      description: 'NJU GPU Slurm cluster defaults and queues',
      content: '# NJU GPU Cluster\nUse partition `a100` for GPU jobs.',
    })) as { skill: any; resource: any }
    assert.equal(savedClusterSkill.skill.name, 'cluster-nju-gpu')
    assert.equal(savedClusterSkill.resource.schedulerDefaults.partition, 'a100')
    assert.equal(savedClusterSkill.resource.schedulerDefaults.qos, 'high')
    assert.equal(savedClusterSkill.resource.schedulerDefaults.cpus, 8)
    assert.equal(savedClusterSkill.resource.schedulerDefaults.walltime, '02:00:00')
    assert.deepEqual(savedClusterSkill.resource.schedulerDefaults.slurmOptions, { constraint: 'a100' })
    assert.equal(savedClusterSkill.resource.clusterProbe.skillName, 'cluster-nju-gpu')

    const savedToolSkill = (await invokeTool(sshTool, {
      action: 'save_skill',
      kind: 'tool',
      resourceId: 'local',
      toolId: 'custom.rdf',
      skillName: 'tool-custom-rdf-local',
      executable: '/opt/tools/rdf.py',
      envActivate: 'conda activate analysis',
      description: 'RDF analyzer env and usage on local machine',
      content: '# RDF Analyzer\nActivate `analysis` conda env before running `/opt/tools/rdf.py`.',
    })) as { skill: any; resource: any }
    assert.equal(savedToolSkill.skill.name, 'tool-custom-rdf-local')
    assert.equal(savedToolSkill.resource.toolEnvs['custom.rdf'].executable, '/opt/tools/rdf.py')
    assert.equal(savedToolSkill.resource.toolEnvs['custom.rdf'].verifiedStatus, 'not_run')
    assert.equal(savedToolSkill.resource.toolEnvs['custom.rdf'].verifiedAt, undefined)

    assert.equal(mock.catalogRevision(), 3)
    const refreshedCandidates = await skillProvider.list(view)
    assert.equal(refreshedCandidates.length, 9)
    const clusterCandidate = refreshedCandidates.find((c) => c.name === 'cluster-nju-gpu')!
    const loadedClusterSkill = await skillProvider.get(clusterCandidate, view)
    assert.ok(loadedClusterSkill)
    assert.match(loadedClusterSkill.content, /partition `a100`/)

    await invokeTool(wfTool, {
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
    })
    const toolList = (await invokeTool(wfTool, { action: 'list_tools' })) as { skills: any[]; customTools: any[] }
    assert.equal(toolList.skills.length, 9)
    assert.ok(toolList.customTools.some((t) => t.id === 'custom.rdf'))

    // Submit custom local job via aimlab_job tool
    const jobTool = mock.tools.get('aimlab_job')!
    const intercept = t.mock.method(JobService.prototype, 'submitJob', async (_input: SubmitJobInput) => { throw new Error('stop before dispatch') })
    try {
      const payload = { kind: 'custom', command: 'echo fixture', qos: 'high', slurmOptions: { exclusive: true }, sessionId: 'http' }
      const response = await invokeHttp(mock.routes, 'POST', '/aimlab/jobs/submit', payload)
      assert.match(response.json().error, /stop before dispatch/)
      await assert.rejects(invokeTool(jobTool, { ...payload, action: 'submit' }), /stop before dispatch/)
      const [http, tool] = intercept.mock.calls.map((call) => call.arguments[0])
      assert.ok(http && tool)
      assert.equal(http.sessionId, 'http')
      assert.equal(http.qos, 'high')
      assert.deepEqual(http.slurmOptions, payload.slurmOptions)
      assert.deepEqual(tool, { ...http, sessionId: agent.session.id })
    } finally {
      intercept.mock.restore()
    }
    const submitted = (await invokeTool(jobTool, {
      action: 'submit',
      kind: 'custom',
      title: 'Echo Smoke',
      resourceId: 'local',
      command: 'echo AIMLAB_SMOKE_OK',
    })) as { job: any }
    assert.equal(submitted.job.status, 'running')
    assert.match(promptFn({ agent }), /当前会话作业: 运行\/排队=1/)
    const otherSession = { ...agent, session: { ...agent.session, id: 'unrelated-session' } }
    assert.equal(promptFn({ agent: otherSession }), '')
    assert.deepEqual(mock.activeTools(otherSession), [])
    assert.deepEqual(await skillProvider.list({ scope: otherSession }), [])
    assert.equal(await skillProvider.get(clusterCandidate, { scope: otherSession }), undefined)
    assert.equal((await invokeHttp(mock.routes, 'POST', '/aimlab/mode', {
      sessionId: otherSession.session.id, enabled: true,
    })).statusCode, 200)
    assert.match(promptFn({ agent: otherSession }), /当前会话作业: 运行\/排队=0/)
    const globalJobs = (await invokeHttp(mock.routes, 'GET', '/aimlab/jobs')).json().jobs as { id: string }[]
    assert.ok(globalJobs.some((job) => job.id === submitted.job.id))
    await invokeTool(jobTool, {
      action: 'control',
      jobId: submitted.job.id,
      controlAction: 'cancel',
    })

    // Delete terminal job via HTTP POST /aimlab/jobs/delete -> cleanly removed, 0 pending stops
    const delTerminal = await invokeHttp(mock.routes, 'POST', '/aimlab/jobs/delete', { jobId: submitted.job.id })
    assert.equal(delTerminal.statusCode, 200)
    const delTerminalJson = delTerminal.json()
    assert.equal(delTerminalJson.deleted, true)
    assert.equal(delTerminalJson.wasActive, false)
    assert.equal(delTerminalJson.backgroundStopQueued, false)

    // Submit a second job and delete it while active via aimlab_job(action="delete") tool
    const submitted2 = (await invokeTool(jobTool, {
      action: 'submit',
      kind: 'custom',
      title: 'Sleep Job To Delete',
      resourceId: 'local',
      command: 'echo AIMLAB_DEL_TEST',
    })) as { job: any }
    const toolDel = (await invokeTool(jobTool, {
      action: 'delete',
      jobId: submitted2.job.id,
    })) as { deleted: boolean; wasActive: boolean; backgroundStopQueued: boolean }
    assert.equal(toolDel.deleted, true)
    assert.equal(toolDel.wasActive, true)
    assert.equal(toolDel.backgroundStopQueued, true)

    await invokeHttp(mock.routes, 'POST', '/aimlab/mode', { sessionId: agent.session.id, enabled: false })
    assert.equal(promptFn({ session: agent.session }), '')
    assert.deepEqual(mock.activeTools(agent), [])
    assert.deepEqual(mock.activeTools(otherSession), [...mock.tools.keys()])
    assert.deepEqual(await skillProvider.list(view), [])
    assert.equal(await skillProvider.get(clusterCandidate, view), undefined)
    assert.equal(await skillProvider.get(candidates[0], view), undefined)
    for (const tool of mock.tools.values()) await assert.rejects(invokeTool(tool, {}), /未启用/)
    const bootAfterDel = (await invokeHttp(mock.routes, 'GET', '/aimlab/bootstrap?sessionId=sess-demo')).json()
    assert.ok(!bootAfterDel.jobs.some((j: any) => j.id === submitted2.job.id))
  } finally {
    mock.dispose()
    if (prevDataDir === undefined) delete process.env.AIMLAB_DATA_DIR
    else process.env.AIMLAB_DATA_DIR = prevDataDir
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function findProps(tree: unknown, matches: (type: unknown, props: Record<string, any>, label: any) => boolean): Record<string, any> | undefined {
  if (!Array.isArray(tree)) return undefined
  const [type, props, ...children] = tree
  if (props && typeof props === 'object' && matches(type, props, children[0])) return props
  for (const child of ['function', 'string', 'symbol'].includes(typeof type) ? children : tree) {
    const found = findProps(child, matches)
    if (found) return found
  }
  return undefined
}

function button(tree: unknown, text: string) {
  const props = findProps(tree, (type, _, label) => type === 'button' && label === text)
  assert.ok(props, text)
  return props
}

function bootstrapView(data: Record<string, unknown>) {
  return Response.json({ settings: {}, skills: [], customTools: [], resources: [], sshStatuses: [], workflows: [], jobs: [], terminals: [], ...data })
}

function loadClientFixture(createElement = (...args: any[]) => args) {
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
    createElement,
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
  const clientPath = resolve('dist/client/client.js')
  const code = readFileSync(clientPath, 'utf8')

  const plugins: Array<{
    id: string
    factory: (hostRequire: (id: string) => unknown) => { apply: (ctx: unknown) => void }
  }> = []
  const sandbox: Record<string, unknown> = {
    AbortController, AbortSignal, EventSource: FixtureEventSource, setTimeout, clearTimeout,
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
  function render([component, props]: any) {
    if (props?.key !== componentKey) {
      unmount()
      componentKey = props?.key
    }
    hookIndex = 0
    const tree = component(props)
    for (const run of pendingEffects.splice(0)) run()
    return tree
  }
  const renderView = (viewKey: string) => {
    const slot = registeredSlots.find((s) => s.id === `aimlab-${viewKey}`)!
    return render(slot.component({ ctx: {}, sessionId: 'draft-session', viewKey })[2])
  }
  const emit = (event: object) => {
    assert.ok(stream?.onmessage)
    stream.onmessage({ data: JSON.stringify(event) })
  }
  return { code, sandbox, registeredSlots, render, renderView, unmount, emit }
}

test('Plugin composer collapses the goal bar with the input and stays open while editing', () => {
  const rule = AIMLAB_CSS.split('}').find((part) =>
    part.includes('[data-aml-composer-disclosure="collapsed"]') && part.includes('visibility: hidden'))
  assert.ok(rule)
  for (const token of ['[data-aml-session-view]', '[data-goal-bar]', '[data-composer-card]', '[data-queue-dock]', 'pointer-events: none']) {
    assert.ok(rule.includes(token), token)
  }

  const { registeredSlots, sandbox, render, unmount } = loadClientFixture()
  const { component } = registeredSlots.find((slot) => slot.id === 'aimlab-composer-disclosure')!
  const read = () => render([component, {}])[1]
  const handlers = new Map<string, (event: { pointerType: string }) => void>()
  let editing = false
  let plugin = true
  let timeout: (() => void) | undefined
  Object.assign(sandbox.window as object, {
    setTimeout(fn: () => void) { timeout = fn; return 1 },
    clearTimeout() { timeout = undefined },
  })
  const seat = {
    parentElement: { querySelector: () => plugin ? {} : null },
    matches: () => false,
    querySelector: (selector: string) => editing && selector.includes('textarea:focus') ? {} : null,
    addEventListener: handlers.set.bind(handlers),
    removeEventListener: handlers.delete.bind(handlers),
  }
  const mouse = (type: string) => handlers.get(type)!({ pointerType: 'mouse' })
  read().ref({ closest: () => seat })
  assert.equal(read()['aria-expanded'], false)
  mouse('pointerenter')
  assert.equal(read()['aria-expanded'], true)
  editing = true
  mouse('pointerleave')
  timeout!()
  assert.equal(read()['aria-expanded'], true)
  editing = false
  mouse('pointerleave')
  timeout!()
  assert.equal(read()['aria-expanded'], false)
  read().onClick()
  assert.equal(read()['data-pinned'], '')
  mouse('pointerenter')
  mouse('pointerleave')
  timeout!()
  assert.equal(read()['aria-expanded'], true)
  read().onClick()
  assert.equal(read()['aria-expanded'], false)
  plugin = false
  mouse('pointerenter')
  assert.equal(read()['aria-expanded'], false)
  unmount()
  assert.equal(handlers.size, 0)
})

test('Built client bundle registers DSH UI slots and scopes parameter drafts to their workflow', async () => {
  const { code, sandbox, registeredSlots, renderView, emit } = loadClientFixture()
  const renderFlow = () => renderView('flow')
  const sidebarSlot = registeredSlots.find((s) => s.name === 'sidebar.panellist' && s.id === 'aimatterlab' && s.label === '科学工作台')
  assert.ok(sidebarSlot)
  const iconTree = sidebarSlot.component({ size: 16 })
  const renderedSvg = typeof iconTree[0] === 'function' ? iconTree[0](iconTree[1]) : iconTree
  assert.equal(renderedSvg[0], 'svg')
  assert.equal(renderedSvg[1].className, 'aml-workflow-icon')
  assert.equal(renderedSvg[1].stroke, 'currentColor')
  assert.equal(renderedSvg[1].width, 16)
  const mark = registeredSlots.find((s) => s.name === 'sidebar.brand.mark')
  assert.ok(mark)
  assert.match(JSON.stringify(mark.component({ size: 24 })), /#8468BE/)
  assert.ok(registeredSlots.some((s) => s.name === 'sidebar.brand.name'))
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.hero.brand.mark'))
  assert.doesNotMatch(JSON.stringify(renderedSvg), /AIMatterLab/)

  for (const selector of [':root', '--dsw-alias-border-l2', '--aml-font-size', '--aml-mono-font-size', '.aml-center-page']) {
    assert.ok(code.includes(selector), selector)
  }
  assert.match(code, /\.aml-composer-disclosure\s*\{\s*display:\s*none;/)

  assert.ok(registeredSlots.some((s) => s.name === 'main' && s.key === 'aimatterlab'))
  assert.ok(registeredSlots.some((s) => s.name === 'settings.section' && s.id === 'aimatterlab' && s.label === '科学计算'))
  assert.ok(registeredSlots.some((s) => s.name === 'settings.section.icon' && s.id === 'aimatterlab'))
  assert.equal(registeredSlots.some((s) => s.name === 'plugins.bundle.config'), false)
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.input.dock' && s.id === 'aimlab-composer-disclosure'))
  assert.deepEqual(registeredSlots.filter((s) => s.name === 'conversation.view').map((s) => [s.id, s.label]), [
    ['aimlab-flow', '流程'], ['aimlab-jobs', '作业'], ['aimlab-connections', '连接'],
  ])

  const workflows = ['one', 'two'].map((id) => ({
    id, title: id, sessionId: 'draft-session', revision: 1, updatedAt: '2026-12-11', edges: [], annotations: [],
    nodes: [{ id: 'shared', label: id, params: [{ key: 'steps', label: 'Steps', type: 'number', value: 1, tier: 1 }], concreteFiles: [] }],
  }))
  const saved: unknown[] = []
  sandbox.fetch = async (url: string, init: RequestInit) => {
    if (url === '/aimlab/workflows/params') {
      saved.push(JSON.parse(String(init.body)))
      return Response.json({ error: 'parameter changed' }, { status: 409 })
    }
    assert.equal(url, '/aimlab/bootstrap?sessionId=draft-session')
    return bootstrapView({ workflows, settings: { defaultFlowLayout: 'overview' } })
  }

  const nodePanel = (tree: unknown) => {
    const panel = findProps(tree, (_type, props) => typeof props.onDraftChange === 'function')
    assert.ok(panel)
    return panel
  }
  renderFlow()
  await setImmediate()
  const firstWorkflow = renderFlow()
  assert.equal(nodePanel(firstWorkflow).layout, 'horizontal')
  const param = workflows[0].nodes[0].params[0]
  nodePanel(firstWorkflow).onDraftChange(param, 99)
  const selector = findProps(firstWorkflow, (type, props) => type === 'select' && props.value === 'one')
  assert.ok(selector)
  selector.onChange({ target: { value: 'two' } })
  const otherWorkflow = renderFlow()
  assert.equal(nodePanel(otherWorkflow).drafts.steps, undefined)
  nodePanel(otherWorkflow).onSaveParams()
  assert.deepEqual(saved, [])
  nodePanel(otherWorkflow).onDraftChange(param, 2)
  emit({ type: 'workflow.updated', workflow: { ...workflows[1], revision: 2,
    nodes: [{ ...workflows[1].nodes[0], params: [{ ...param, value: 4 }] }] } })
  nodePanel(renderFlow()).onSaveParams()
  await setImmediate()
  assert.deepEqual(saved, [{ workflowId: 'two', nodeId: 'shared', updates: { steps: 2 }, expectedValues: { steps: 1 } }])
  assert.equal(nodePanel(renderFlow()).drafts.steps, 2)
  assert.match(JSON.stringify(renderFlow()), /parameter changed/)
  selector.onChange({ target: { value: 'one' } })
  assert.equal(nodePanel(renderFlow()).drafts.steps, 99)
})

test('Built composer has one mode switch and reacts only to the current session', async () => {
  const { sandbox, registeredSlots, render, unmount, emit } = loadClientFixture()
  const leftSlots = registeredSlots.filter(({ name }) => name === 'conversation.input.left')
  assert.deepEqual(leftSlots.map(({ id }) => id), ['aimlab-quick-pill'])
  const [pillSlot] = leftSlots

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
  const broadcast = (event: Record<string, unknown>) => emit({ ...event, eventSequence: ++eventSequence })
  Object.assign(sandbox, {
    fetch: async (url: string, init: RequestInit = {}) => {
      const endpoint = new URL(url, 'https://fixture.invalid')
      if (endpoint.pathname === '/aimlab/mode' && init.method === 'POST') {
        const write = JSON.parse(String(init.body)) as { sessionId: string; enabled: boolean }
        writes.push(write)
        modes.set(write.sessionId, write.enabled)
        if (!write.enabled) throw new Error('Fixture write committed but response was lost')
        broadcast({ type: 'mode.updated', ...write })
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
    const tree = render(pillSlot.component({ sessionId }))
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

    assert.equal(renderPill('round-two')['data-state'], 'unknown', 'Session switch must wait for a confirmed mode')
    await assertState('off', false, 'round-two')
    assert.ok(reads.includes('round-two'))
    renderPill('round-three')
    modes.set('round-three', true)
    broadcast({ type: 'ready' })
    await assertState('enabled', true, 'round-three')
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

test('SSH editor preserves scheduler defaults and reports duplicate lines and host errors', async () => {
  const defaults = { account: 'acct', cpus: 6, gpus: 0, walltime: '1:00', partition: 'gpu', queue: 'cpu' }
  const queues = Array.from({ length: 150 }, (_, i) => 'partition-' + i)
  const modules = Array.from({ length: 1000 }, (_, i) => 'module-' + i).join('\n')
  const resource = {
    id: 'ssh', kind: 'ssh', scheduler: 'slurm', ssh: { host: 'cluster', username: 'test' }, probeTimeoutSeconds: 90,
    clusterProbe: { scheduler: 'slurm', scope: 'full', queues, modules, warnings: ['cached modules'] },
    schedulerDefaults: { ...defaults, qos: 'old', slurmOptions: { exclusive: true } },
  }
  const controls = new Map<string, any>()
  const { sandbox, renderView, render: renderChild } = loadClientFixture((type: unknown, props: any, ...children: any[]) => {
    if (props?.probe) controls.set('probe', [type, { ...props, key: 'probe' }])
    if (type === 'label' && typeof children[0] === 'string') controls.set(children[0].split('（')[0], children[1][1])
    if (type === 'form') controls.set('submit', props.onSubmit)
    if (props?.role === 'alert') controls.set('error', children[0])
    return [type, props, ...children]
  })
  const writes: any[] = []
  sandbox.fetch = async (url: string, init: RequestInit) => {
    if (url.startsWith('/aimlab/bootstrap')) return bootstrapView({ resources: [resource] })
    if (url === '/aimlab/resources/delete') return Response.json({ error: '仍有作业' }, { status: 409 })
    assert.equal(url, '/aimlab/resources')
    writes.push(JSON.parse(String(init.body)))
    return Response.json({ error: '站点选项不可用' }, { status: 400 })
  }
  const render = () => { controls.clear(); return renderView('connections') }
  const change = (key: string, value: string) => { controls.get(key).onChange({ target: { value } }); render() }
  const save = async () => { controls.get('submit')({ preventDefault() {} }); await setImmediate(); render() }
  render()
  await setImmediate()
  button(render(), '编辑').onClick()
  render()
  assert.equal(controls.get('附加选项').value, '--exclusive')
  assert.equal(controls.get('默认 CPU 数').value, '6')
  assert.equal(controls.get('默认时限').value, '1:00')
  assert.equal(controls.get('默认账户').value, 'acct')
  change('默认 CPU 数', '1.5')
  await save()
  assert.match(controls.get('error'), /正整数/)
  change('默认 CPU 数', '8')
  change('默认时限', '02:00:00')
  change('默认账户', 'team')
  change('默认分区 / 队列 (可选)', 'custom')
  change('每项探测超时', '')
  change('QoS', 'new')
  change('附加选项', '--exclusive\n--exclusive')
  await save()
  assert.match(controls.get('error'), /重复/)
  assert.equal(writes.length, 0)
  change('附加选项', '--exclusive\n--site-name=a=b')
  await save()
  assert.equal(writes[0].probeTimeoutSeconds, null)
  assert.deepEqual(writes[0].schedulerDefaults, {
    ...defaults, account: 'team', cpus: 8, walltime: '02:00:00', partition: 'custom', qos: 'new',
    slurmOptions: { exclusive: true, 'site-name': 'a=b' },
  })
  assert.equal(controls.get('error'), '站点选项不可用')
  assert.equal(controls.get('QoS').value, 'new')
  button(render(), '删除连接').onClick()
  await setImmediate()
  render()
  assert.equal(controls.get('error'), '仍有作业')
  const probe = controls.get('probe')
  renderChild(probe)[1].onToggle({ currentTarget: { open: true } })
  const detail = renderChild(probe)
  for (const text of [queues.join('、'), modules, 'cached modules']) assert.ok(JSON.stringify(detail).includes(JSON.stringify(text)))
})

test('Workflow editor keeps conflicts and reload errors inside the open file dialog', async () => {
  const { sandbox, renderView } = loadClientFixture()
  const file = { id: 'in', relativePath: 'in.txt', sha256: 'initial' }
  const workflow = { id: 'flow', sessionId: 'draft-session', annotations: [], edges: [], nodes: [{ id: 'node', params: [], concreteFiles: [file] }] }
  let reload = 0
  sandbox.fetch = async (url: string, init: RequestInit) => {
    if (url.startsWith('/aimlab/bootstrap')) return bootstrapView({ workflows: [workflow] })
    if (url.startsWith('/aimlab/workflows/file?')) return Response.json({ file, content: reload ? 'reloaded' : 'original' })
    if (url === '/aimlab/workflows/sync') return ++reload === 1 ? Response.json({ error: 'disk unavailable' }, { status: 500 }) : Response.json({ workflow })
    assert.equal(JSON.parse(String(init.body)).expectedSha256, 'initial')
    return Response.json({ code: 'FILE_CONFLICT', error: 'changed' }, { status: 409 })
  }
  const view = () => renderView('flow')
  view()
  await setImmediate()
  findProps(view(), (_, p) => p.onOpenFile)?.onOpenFile('in')
  await setImmediate()
  const dialog = () => view().find((item: any) => item?.[1]?.className === 'aml-modal-backdrop')
  const editor = () => findProps(dialog(), (t) => t === 'textarea')!
  editor().onChange({ target: { value: 'edited' } })
  for (const [label, expected] of [['确认保存并同步', 'changed'], ['重新加载磁盘最新内容', 'disk unavailable'], ['重新加载磁盘最新内容', 'reloaded']]) {
    button(dialog(), label).onClick()
    await setImmediate()
    assert.ok(JSON.stringify(dialog()).includes(expected))
    assert.equal(editor().value, expected === 'reloaded' ? expected : 'edited')
  }
})

test('Flow nodes show live water levels for the submitted revision and clear them on edit', async () => {
  const frames: any[] = []
  const { sandbox, renderView, render, emit, unmount } = loadClientFixture((type: unknown, props: any, ...children: any[]) => {
    if (props?.mode === 'flow') frames.push([type, props])
    return [type, props, ...children]
  })
  const node = { id: 'a', label: 'Scan', toolId: 'tool', status: 'ready', params: [], concreteFiles: [] }
  const workflow = { id: 'wf', revision: 4, sessionId: 'draft-session', nodes: [node], edges: [], annotations: [] }
  const job = { id: 'job', kind: 'workflow', workflowId: 'wf', workflowRevision: 4, sessionId: workflow.sessionId, submittedAt: '2026-12-12' }
  sandbox.fetch = async () => bootstrapView({ workflows: [workflow] })
  renderView('flow')
  await setImmediate()
  const states = ['queued', 'running', 'completed', 'failed', 'unknown']
  for (const status of states) {
    emit({ type: 'job.updated', job: { ...job, status, nodes: [{ nodeId: node.id, status }] } })
    renderView('flow')
  }
  emit({ type: 'workflow.updated', workflow: { ...workflow, revision: 5 } })
  renderView('flow')
  unmount()
  assert.equal(frames.length, states.length + 1)
  for (const [i, frame] of frames.entries()) {
    const tree = render(frame)
    const card = findProps(tree, (t, p) => t === 'button' && p.className?.startsWith('aml-dag-node '))!
    assert.equal(card['data-run-status'], states[i])
    assert.equal(Boolean(findProps(tree, (_, p) => p.className === 'aml-node-fill')), ['running', 'completed'].includes(states[i]))
    assert.equal(Boolean(findProps(tree, (_, p) => p.className === 'aml-node-wave')), states[i] === 'running')
  }
  unmount()
})

test('Global jobs show submitted edges and only the current attempt’s logs and plot', async () => {
  const { sandbox, renderView, emit } = loadClientFixture()
  const nodes = ['a', 'b', 'c'].map((nodeId) => ({
    nodeId, attemptId: 'one', status: nodeId === 'c' ? 'failed' : 'running', parentNodeIds: nodeId === 'c' ? ['a', 'b'] : [],
    label: nodeId, toolId: nodeId, paramsSnapshot: [], concreteFiles: [], resourceId: 'local',
  }))
  const job = { id: 'job', kind: 'workflow', status: 'partial_failed', nodes, workflowId: 'other-session' }
  let resolveFirst!: (value: Response) => void
  let resolvePlot!: (value: Response) => void
  sandbox.fetch = async (url: string) => {
    if (url.startsWith('/aimlab/bootstrap')) return bootstrapView({ jobs: [job] })
    if (url.startsWith('/aimlab/jobs/plot')) return new Promise<Response>((resolve) => { resolvePlot = resolve })
    if (url.includes('nodeId=a')) return new Promise<Response>((resolve) => { resolveFirst = resolve })
    return Response.json({ stdout: url.includes('nodeId=b') ? 'stdout-b' : 'stdout-c', files: ['data.csv'] })
  }
  const view = () => renderView('jobs')
  const graph = () => findProps(view(), (_, p) => p.mode === 'job')!
  view()
  await setImmediate()
  assert.equal(JSON.stringify(graph().edges.map((e: any) => [e.fromNodeId, e.toNodeId])), '[["a","c"],["b","c"]]')
  graph().onSelectNode('b')
  view()
  await setImmediate()
  resolveFirst(Response.json({ stdout: 'stdout-a', files: [] }))
  await setImmediate()
  assert.match(JSON.stringify(view()), /stdout-b/)
  button(view(), '预览曲线').onClick()
  graph().onSelectNode('c')
  assert.doesNotMatch(JSON.stringify(view()), /stdout-b|重试该节点/)
  resolvePlot(Response.json({ fileName: 'stale.csv', columns: ['x'], points: [[1]] }))
  await setImmediate()
  assert.doesNotMatch(JSON.stringify(view()), /stale.csv/)
  assert.match(JSON.stringify(view()), /stdout-c/)
  emit({ type: 'job.updated', job: { ...job, flowEdges: [], nodes: nodes.map((n) => ({ ...n, attemptId: 'two' })) } })
  assert.equal(graph().edges.length, 0)
  assert.doesNotMatch(JSON.stringify(view()), /stdout-c/)
})
