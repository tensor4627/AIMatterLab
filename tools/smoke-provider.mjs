import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { once } from 'node:events'
import { runDesktopSmoke, waitForScienceMode } from './smoke-desktop.mjs'

const model = 'lab-offline'
const responseText = 'Local provider verification complete'
// The provider simulates only model output. The real host dispatches the tool,
// persists its files under this session's temporary workspace and draws the DAG.
// The smoke test never submits a job, opens a terminal or connects to SSH.
const fixture = {
  action: 'upsert',
  workflowId: 'offline-demo',
  title: '材料数据分析示例',
  nodes: [
    {
      id: 'prepare', label: '整理结构', toolId: 'prepare', toolName: '数据准备', command: 'echo prepare',
      inputs: [{ name: 'structure.xyz', role: 'user_input' }],
      outputs: [{ name: 'structures.json', role: 'intermediate' }],
      params: [{
        key: 'frames', label: '结构帧数', tier: 1, type: 'number', value: 32, fileRef: 'input',
        binding: { kind: 'json_path', path: 'frames' },
      }],
      concreteFiles: [{ id: 'input', label: 'input.json', relativePath: 'input.json', format: 'json', content: '{}' }],
    },
    {
      id: 'sample', label: '筛选样本', toolId: 'sample', toolName: '样本筛选', command: 'echo sample',
      inputs: [{ name: 'structures.json' }], outputs: [{ name: 'samples.csv', role: 'intermediate' }],
    },
    {
      id: 'report', label: '统计汇总', toolId: 'report', toolName: '汇总', command: 'echo report',
      inputs: [{ name: 'samples.csv' }], outputs: [{ name: 'summary.json', role: 'target' }],
    },
  ],
  edges: [
    { id: 'first', fromNodeId: 'prepare', fromPort: 'structures.json', toNodeId: 'sample', toPort: 'structures.json' },
    { id: 'last', fromNodeId: 'sample', fromPort: 'samples.csv', toNodeId: 'report', toPort: 'samples.csv' },
  ],
}

async function checkParameterSync({ page, flow, workflow, screenshot }) {
  // Check actual bytes independently of the host response. Reject any file
  // outside the test home, including a link crossing the workspace boundary.
  const file = workflow.nodes[0].concreteFiles[0]
  const temp = await realpath(tmpdir())
  const expected = join('.aimatterlab', 'workflows', 'offline-demo', 'nodes', 'prepare', 'input.json')
  const root = await realpath(workflow.workspaceRoot)
  const path = relative(temp, root).split(sep)
  assert.match(path[0], /^aimatterlab-smoke-[A-Za-z0-9]{6}$/)
  assert.ok(!path.includes('..') && !path.includes('.'))
  const checkDisk = async frames => {
    const target = await realpath(file.absolutePath)
    assert.equal(relative(root, target), expected)
    const data = JSON.parse(await readFile(target, 'utf8'))
    assert.deepEqual(data, { frames })
  }

  await checkDisk(32)
  await flow.locator('.aml-rail-item[title="整理结构"]').click()
  const frames = flow.getByRole('spinbutton', { name: '结构帧数' })
  assert.equal(await frames.inputValue(), '32')
  await frames.fill('64')
  await flow.locator('.aml-review-file [data-change="add"] code').filter({ hasText: /"frames": 64/ }).waitFor()
  await checkDisk(32)
  await screenshot('parameter-diff')
  await flow.getByRole('button', { name: '保存并同步文件', exact: true }).click()
  await flow.getByText('参数已保存并同步至确定形式文件').waitFor()
  await checkDisk(64)
  const state = await page.evaluate(async () => (await fetch('/aimlab/bootstrap')).json())
  assert.equal(state.workflows[0].revision, 2)
  assert.equal(state.workflows[0].nodes[0].params[0].value, 64)
  assert.equal(state.jobs.length, 0)
  console.log('PASS · input.json on disk, unsaved preview, 32 → 64 and revision 2 without job submission')
}

export async function runProviderSmoke(onWorkflow, beforeProvider) {
  const observed = { issued: false, returned: false, debugBanner: false }
  let firstTurn
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const part of request) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks))
    if (body.model !== model || !Array.isArray(body.messages)) {
      response.writeHead(400).end()
      return
    }
    const prompt = JSON.stringify(body.messages)
    // The native session-title request has no tools. Check the first actual
    // agent call, before a tool result can introduce any scientific context.
    if (!firstTurn && body.tools?.length) {
      firstTurn = {
        tools: new Set(body.tools.map(tool => tool.function?.name)),
        identity: prompt.includes('You are AIMatterLab, a scientific computing and coding assistant'),
        guidance: prompt.includes('仅适用于本会话的计算任务'),
      }
    }
    observed.debugBanner ||= prompt.includes('DeepSeek Harness implementation checkout')
    observed.returned ||= body.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('offline-demo'))
    const issue = !observed.issued && body.tools?.some(t => t.function?.name === 'aimlab_workflow')
    observed.issued ||= issue
    const call = { id: 'call_smoke', type: 'function', function: { name: 'aimlab_workflow', arguments: JSON.stringify(fixture) } }
    const finish = issue ? 'tool_calls' : 'stop'
    const common = { id: 'chatcmpl-smoke', model, created: Math.floor(Date.now() / 1000) }
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const data = issue ? { tool_calls: [{ index: 0, ...call }] } : { content: responseText }
      for (const delta of [{ role: 'assistant' }, data, {}]) {
        const packet = { ...common, object: 'chat.completion.chunk', choices: [
          { index: 0, delta, finish_reason: Object.keys(delta).length ? null : finish },
        ] }
        response.write('data: ' + JSON.stringify(packet) + '\n\n')
      }
      response.end('data: [DONE]\n\n')
    } else {
      response.writeHead(200, { 'content-type': 'application/json' })
      const message = issue ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: responseText }
      response.end(JSON.stringify({ ...common, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }] }))
    }
  })
  async function testProvider({ page, dialog, hero, phase, screenshot }) {
    let modeWrites = 0
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/aimlab/mode') modeWrites++
    })
    await beforeProvider?.(page)
    phase('create loopback provider')
    await hero.getByRole('button', { name: /模型设置|Model settings/ }).click()
    await dialog.getByRole('button', { name: /添加模型提供商|Add model provider/ }).click()
    await dialog.getByText(/^(自定义模型 API|Custom model API)$/).first().click()
    await dialog.getByPlaceholder('acme-gateway').fill('lab-local')
    await dialog.getByPlaceholder('https://gateway.example/v1').fill('http://127.0.0.1:' + server.address().port + '/v1')
    await dialog.getByLabel(/^(API 协议|API protocol)$/).selectOption('openai-completions')
    await dialog.getByLabel(/^(API 密钥|API key)$/).last().fill('local-smoke-fixture')
    await dialog.getByRole('button', { name: /^(添加模型|Add model)$/ }).last().click()
    await dialog.getByLabel(/^(模型 ID|Model ID) 1$/).last().fill(model)
    await dialog.getByRole('button', { name: /^(创建提供商|Create provider)$/ }).click()
    await dialog.getByPlaceholder('acme-gateway').waitFor({ state: 'hidden' })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    phase('choose offline model')
    await waitForScienceMode(page, true)
    const card = page.locator('[data-composer-card]')
    if (!await card.getByText(model, { exact: true }).isVisible()) {
      await card.getByText(/请选择模型|Select model|Choose model/).click()
      await page.locator('[data-model-id="' + model + '"]').click()
    }
    await card.getByText(model, { exact: true }).first().waitFor()
    phase('local chat completion')
    const editor = card.locator('[contenteditable="true"]')
    await editor.click()
    await page.keyboard.insertText('通过流程工具创建材料数据分析示例，仅预览，不提交作业。')
    await editor.press('Enter')
    await page.getByText(responseText).first().waitFor({ timeout: 30000 })
    await screenshot(onWorkflow ? 'session' : 'provider-session')
    console.log('PASS · native custom provider, loopback request and rendered response')
    phase('first agent request with science on by default')
    assert.equal(modeWrites, 0, 'Science must work without turning on the session switch')
    assert.ok(firstTurn, 'No tool-enabled agent request')
    for (const name of ['aimlab_workflow', 'aimlab_job', 'aimlab_ssh']) {
      assert.ok(firstTurn.tools.has(name), 'Missing tool ' + name)
    }
    assert.ok(firstTurn.identity, 'Native preset did not identify the assistant')
    assert.ok(firstTurn.guidance, 'Missing session science guidance')
    assert.ok(!observed.debugBanner, 'Development instructions present in a release session')
    assert.ok(observed.returned, 'No workflow returned to the provider')
    console.log('PASS · first agent request includes science guidance and tools without a mode change')

    phase('workflow tab')
    await page.getByRole('tab', { name: '流程', exact: true }).click()
    const flow = page.locator('[data-aml-session-view="flow"]')
    await flow.getByText(fixture.title, { exact: true }).waitFor()
    assert.equal(await flow.locator('.aml-rail-item').count(), 3)
    await flow.getByText('结构帧数').first().waitFor()
    const { workflows } = await page.evaluate(async () => (await fetch('/aimlab/workflows')).json())
    assert.equal(workflows.length, 1)
    const [workflow] = workflows
    assert.equal(workflow.id, fixture.workflowId)
    assert.equal(workflow.edges.length, 2)
    assert.equal(workflow.revision, 1)
    assert.equal(workflow.nodes[0].params[0].value, 32)
    await screenshot(onWorkflow ? 'flow' : 'provider-flow')
    console.log('PASS · real tool invocation, session flow tab and three-node DAG')
    if (onWorkflow) await onWorkflow({ page, flow, workflow, screenshot, phase })
    phase('parameter and file sync')
    await checkParameterSync({ page, flow, workflow, screenshot: name => screenshot(onWorkflow ? name : 'provider-' + name) })
  }

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await runDesktopSmoke(testProvider)
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

if (import.meta.main) await runProviderSmoke()
