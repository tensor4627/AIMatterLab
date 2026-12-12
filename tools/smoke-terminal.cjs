'use strict'

// Run with the product's Node executable. Resolve ConPTY exactly as the
// bundled SSH host would, without opening a network connection or a shell.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { dirname, join, relative, sep } = require('node:path')
const runtime = dirname(process.execPath)
assert.equal(process.version, 'v24.22.3')
const host = createRequire(join(runtime, 'node_modules/aimatterlab/dist/host/index.js'))
const id = '@lydell/node-pty'
assert.ok(relative(runtime, host.resolve(id)).startsWith('node_modules' + sep))
const pty = host(id).spawn(process.execPath, [
  '-e', "if (!process.stdout.isTTY) process.exit(1); console.log('AIMatterLab-' + (6 * 7))",
], { cols: 100, rows: 24, useConptyDll: true, cwd: process.cwd(), env: process.env })
let output = ''
const timer = setTimeout(() => {
  pty.kill()
  throw new Error('Bundled terminal did not exit')
}, 12000)
pty.onData(text => { output += text })
pty.onExit(({ exitCode }) => {
  clearTimeout(timer)
  assert.equal(exitCode, 0)
  assert.ok(output.includes('AIMatterLab-42'), 'No terminal response')
  // Leave the process to exit naturally. An orphaned reader trips the outer timeout.
  console.log('PASS · bundled Node and local Windows ConPTY output')
})
