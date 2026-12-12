import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const { externalLink, hostOptions, launchUrl, localRequest, shellFile, supervise } =
  createRequire(import.meta.url)('../desktop/host.cjs')
const runtime = resolve('test runtime')
const userData = resolve('独立用户目录')
const origin = 'http://127.0.0.1:43876'
const launch = origin + '/?token=local_test-123'

test('desktop launches only the pinned CLI with a private science and host profile', () => {
  const { executable, args, options } = hostOptions(runtime, userData, {
    Path: 'shell-path', DSH_HOME: 'original', dsh_agents_home: 'original', DSH_PRIMARY_RUNTIME: 'original',
    AIMLAB_DEFAULT_MODE: '0', AIMLAB_DATA_DIR: 'original', AIMATTERLAB_USER_DATA: 'ignored', NODE_OPTIONS: '--inspect',
    ELECTRON_RUN_AS_NODE: '1', NODE_PATH: 'external', DEEPSEEK_API_KEY: 'fake-provider',
  })
  assert.equal(executable, join(runtime, 'node.exe'))
  assert.deepEqual(args.slice(2), [
    join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'web',
    '--patch', join(runtime, 'node_modules', 'aimatterlab', 'cordis.patch.yml'),
    '--host', '127.0.0.1', '--port', '0', '--no-open',
  ])
  assert.equal(options.cwd, join(userData, 'workspace'))
  assert.equal(options.windowsHide, true)
  assert.deepEqual(options.env, {
    Path: 'shell-path', DEEPSEEK_API_KEY: 'fake-provider', DSH_TELEMETRY_DISABLED: '1',
    DSH_HOME: join(userData, 'harness'), DSH_AGENTS_HOME: join(userData, 'agents'),
    AIMLAB_DATA_DIR: join(userData, 'science'), AIMLAB_DEFAULT_MODE: '1',
  })
})

test('host control line requires the authenticated loopback root and one token', () => {
  assert.equal(launchUrl('dsh web: ' + launch + '\r').href, launch)
  for (const value of [
    'http://localhost:1234/?token=x', 'https://127.0.0.1:1234/?token=x',
    'http://127.0.0.1:0/?token=x', 'http://127.0.0.1:65537/?token=x',
    'http://127.0.0.1:1234@bad.invalid/?token=x', 'http://127.0.0.1:1234/login?token=x',
    launch + '&redirect=elsewhere', launch + '#x', origin + '/', origin + '/?token=',
  ]) assert.equal(launchUrl('dsh web: ' + value), null)
  assert.equal(launchUrl('untrusted dsh web: ' + launch), null)
})

test('only the exact packaged status path survives Windows short-name URL encoding', () => {
  const file = resolve('RUNNER~1', '安装测试 [Full]', 'resources', 'app.asar', 'desktop', 'status.html')
  const href = pathToFileURL(file).href
  assert.ok(shellFile(href + '#startup', file))
  assert.ok(shellFile(href.replace('%7E', '~').replace('%5B', '[').replace('%5D', ']') + '#loading', file))
  for (const other of [href + '.bak', href + '?source=other', href.replace('status.html', 'other.html'),
    'file://remote/share/status.html', 'file:///%2f', 'file:///%zz', 'http://127.0.0.1/status.html']) {
    assert.equal(shellFile(other, file), false)
  }
})

test('local API and websocket authority is distinct from browser link targets', () => {
  assert.ok(localRequest(origin + '/aimlab/settings', origin))
  assert.ok(localRequest('ws://127.0.0.1:43876/api/remote.mux', origin))
  assert.equal(externalLink('https://example.org/a?q=test'), 'https://example.org/a?q=test')
  assert.equal(externalLink('http://example.org/'), 'http://example.org/')
  for (const value of [
    'file:///C:/test', 'javascript:alert(1)', 'data:text/html,hi', 'custom://foo',
    'https://alice:secret@example.org', 'http://localhost/', 'http://127.1/',
    'http://127.0.0.1:43877/', 'http://not.local\\@example.org/', 'http://[::1]/',
  ]) {
    assert.equal(localRequest(value, origin), false)
    assert.equal(externalLink(value), null)
  }
  assert.equal(localRequest(origin, undefined), false)
  assert.equal(localRequest('https://example.org', origin), false)
  assert.equal(externalLink(launch), null)
})

function startTestChild(code: string, timeout?: number) {
  const { args, options } = hostOptions(runtime, userData, {})
  const child = spawn(process.execPath, [...args.slice(0, 2), '-e', code], {
    stdio: options.stdio, windowsHide: true,
  })
  return { child, ...supervise(child, timeout) }
}

test('split launch line works, and repeated stop requests allow native cleanup', { timeout: 15000 }, async () => {
  const run = startTestChild([
    "process.on('SIGTERM', () => process.exit(37))",
    "process.stdout.write('other logs\\ndsh web: http://127.')",
    "setTimeout(() => console.log('0.0.1:43876/?token=local_test-123'), 30)",
  ].join('\n'))
  try {
    assert.equal((await run.ready).href, launch)
    assert.equal(run.stop(), run.stop())
    await run.ended
    assert.equal(run.child.exitCode, 37)
  } finally {
    await run.stop()
  }
})

test('host startup fails closed on early exit and timed-out children are reaped', { timeout: 15000 }, async () => {
  const crash = startTestChild('process.exit(1)')
  await assert.rejects(crash.ready, /startup/)
  const stalled = startTestChild("setInterval(() => {}, 10000)", 300)
  await assert.rejects(stalled.ready, /timeout/)
  await stalled.ended
  assert.ok(stalled.child.exitCode !== null || stalled.child.signalCode)
})
