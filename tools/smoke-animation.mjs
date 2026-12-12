// Exercise the actual workflow and actual client with synthetic read-only
// job notifications. No scheduler or process is invoked by these fixtures.
import assert from 'node:assert/strict'
import { runProviderSmoke } from './smoke-provider.mjs'

async function observeEvents(page) {
  await page.addInitScript(() => {
    const Stream = window.EventSource
    window.EventSource = class extends Stream {
      constructor(url, options) {
        super(url, options)
        if (new URL(this.url).pathname === '/aimlab/events') window.scienceTestStream = this
      }
    }
  })
  await page.reload()
  await page.locator('.aml-home').waitFor()
}

await runProviderSmoke(async ({ page, flow, workflow, screenshot, phase }) => {
  phase('revision-scoped workflow animation')
  const emit = (revision, statuses, submittedAt = '2026-12-12T10:00:00Z') => page.evaluate(job => {
    const data = JSON.stringify({ type: 'job.updated', job })
    window.scienceTestStream.dispatchEvent(new MessageEvent('message', { data }))
  }, {
    id: 'fixture-' + revision, kind: 'workflow', status: 'running', submittedAt,
    sessionId: workflow.sessionId, workflowId: workflow.id, workflowRevision: revision,
    nodes: workflow.nodes.map(({ id }, index) => ({ nodeId: id, status: statuses[index] })),
  })
  assert.equal(workflow.nodes.length, 3)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const statuses = ['completed', 'running', 'pending']
  await emit(workflow.revision, statuses)
  const active = flow.locator('.aml-dag-node[data-run-status="running"]')
  await active.waitFor()
  await emit(workflow.revision + 1, ['failed', 'failed', 'failed'], '2026-12-12T11:00:00Z')
  await flow.locator('.aml-dag-node[data-run-status="completed"] .aml-node-fill').waitFor()
  const wave = active.locator('.aml-node-wave')
  assert.equal(await wave.evaluate(el => getComputedStyle(el).animationName), 'aml-wave')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await wave.evaluate(el => getComputedStyle(el).animationName), 'none')
  const ratio = await active.locator('.aml-node-fill').evaluate(el =>
    new DOMMatrixReadOnly(getComputedStyle(el).transform).m42 / el.offsetHeight)
  assert.ok(Math.abs(ratio - 0.5) < 0.01, 'Running indicator must remain half full with reduced motion')
  await screenshot('flow-simulated-running')
  await flow.getByRole('button', { name: '收起为小图' }).click()
  await flow.locator('.aml-dag-mini-node[data-run-status="running"] .aml-node-wave').waitFor()
  await emit(workflow.revision, ['completed', 'completed', 'failed'])
  await flow.locator('.aml-dag-mini-node[data-run-status="failed"]').waitFor()
  assert.equal(await flow.locator('.aml-dag-mini-node .aml-node-fill').count(), 2)
  await flow.getByRole('button', { name: '展开流程图' }).click()
  await flow.locator('.aml-dag-node[data-run-status="failed"]').waitFor()
  assert.equal(await flow.locator('.aml-dag-node .aml-node-wave').count(), 0)
  await screenshot('flow-simulated-failure')
  const jobs = await page.evaluate(async () => (await (await fetch('/aimlab/bootstrap')).json()).jobs)
  assert.equal(jobs.length, 0, 'The isolated visual test must not submit or persist jobs')
  console.log('PASS · animation, reduced motion, revision isolation, mini-map and failed state (synthetic events)')
}, observeEvents)
