import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { AimlabEvent, ResourceRecord } from '../src/shared/types.ts'
import { TerminalPool } from '../src/ssh/terminal.ts'
import { buildControlMasterArgs, SshManager } from '../src/ssh/transport.ts'
import { openWinRelay, type PtySpawner, type WinRelaySession } from '../src/ssh/win-relay.ts'
import type { StateDatabase } from '../src/storage/db.ts'

const keyResource: ResourceRecord = {
  id: 'fixture', name: 'SSH fixture', kind: 'ssh', scheduler: 'slurm', toolEnvs: {}, createdAt: '', updatedAt: '',
  ssh: { host: 'fixture.invalid', port: 22, username: 'fixture', authMode: 'key', remoteWorkspaceRoot: '~/fixture' },
}

function tempDir(t: TestContext): string {
  const root = realpathSync(tmpdir())
  const dir = mkdtempSync(join(root, 'aimlab-ssh-test-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), root)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function fakeChild() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, exitCode: null as number | null, signalCode: null,
    kill() { return true },
  })
  // Consume stdin, as an actual subprocess would do.
  stdin.resume()
  return {
    child,
    finish(code: number, output?: string, error?: string) {
      queueMicrotask(() => {
        stdout.end(output)
        stderr.end(error)
        child.exitCode = code
        child.emit('close', code, null)
      })
    },
  }
}

function mockOpenSsh(t: TestContext, onLaunch: (args: string[], process: ReturnType<typeof fakeChild>) => void): void {
  const spawn = t.mock.method(childProcess, 'spawn', (_program: string, args: string[]) => {
    const fixture = fakeChild()
    onLaunch(args, fixture)
    return fixture.child as unknown as childProcess.ChildProcess
  })
  const wsl = t.mock.method(childProcess, 'execFileSync', () => 'fixture-wsl\n')
  syncBuiltinESMExports()
  t.after(() => { spawn.mock.restore(); wsl.mock.restore(); syncBuiltinESMExports() })
}

function makeSshManager(dataDir: string, resource = keyResource, emit: (event: AimlabEvent) => void = () => {}): SshManager {
  const db = { dataDir, getResource: () => resource } as unknown as StateDatabase
  return new SshManager(db, emit)
}

test('passive health checks never start a key master, and concurrent active requests share one attempt and backoff', async (t) => {
  let keyStarts = 0
  let keyProcess: ReturnType<typeof fakeChild> | undefined
  mockOpenSsh(t, (args, process) => {
    if (args.includes('-f')) {
      keyStarts += 1
      keyProcess = process
      return
    }
    assert.ok(args.includes('ProxyCommand=/bin/false'))
    assert.ok(args.includes('-O'))
    process.finish(255)
  })
  const ssh = makeSshManager(tempDir(t))
  assert.equal((await ssh.checkAlive(keyResource.id, { autoConnect: false })).state, 'disconnected')
  assert.equal(keyStarts, 0)
  const requests = Array.from({ length: 8 }, () => ssh.checkAlive(keyResource.id))
  await setImmediate()
  assert.equal(keyStarts, 1)
  assert.ok(keyProcess)
  keyProcess.finish(255, '', 'synthetic connection failure')
  assert.deepEqual((await Promise.all(requests)).map((status) => status.state), Array(8).fill('error'))
  assert.equal((await ssh.checkAlive(keyResource.id)).state, 'error')
  assert.equal(keyStarts, 1)
})

test('background operations share a master and queue one command at a time for the same resource', async (t) => {
  const started: string[] = []
  let first: ReturnType<typeof fakeChild> | undefined
  mockOpenSsh(t, (args, process) => {
    assert.ok(args.includes('ProxyCommand=/bin/false'))
    if (args.includes('-O')) { process.finish(0); return }
    const command = args.at(-1) ?? ''
    started.push(command)
    if (command === 'poll-a') first = process
    else process.finish(0, command)
  })
  const ssh = makeSshManager(tempDir(t))
  const a = ssh.exec(keyResource.id, 'poll-a', { autoConnect: false })
  const b = ssh.exec(keyResource.id, 'poll-b', { autoConnect: false })
  await setImmediate()
  assert.deepEqual(started, ['poll-a'])
  assert.ok(first)
  first.finish(0, 'first')
  assert.deepEqual((await Promise.all([a, b])).map((result) => result.stdout), ['first', 'poll-b'])
  assert.deepEqual(started, ['poll-a', 'poll-b'])
})

test('a partial failed ControlMaster download preserves the destination, and a verified stream replaces it', async (t) => {
  let downloadExit = 1
  const dir = tempDir(t)
  mockOpenSsh(t, (args, process) => {
    assert.ok(args.includes('ProxyCommand=/bin/false'))
    if (args.includes('-O')) { process.finish(0); return }
    if (args.includes('-b')) { process.finish(1, '', 'no SFTP'); return }
    assert.match(args.at(-1) ?? '', /^cat -- "\$HOME"'\/remote.bin'$/)
    process.finish(downloadExit, downloadExit ? 'partial payload' : 'complete payload', 'synthetic failure')
  })
  const ssh = makeSshManager(dir)
  const original = join(dir, 'download.bin')
  writeFileSync(original, 'existing target')
  const input = { direction: 'download', localPath: original, remotePath: '~/remote.bin' } as const
  await assert.rejects(ssh.transfer(keyResource.id, input), /SSH download failed/)
  assert.equal(readFileSync(original, 'utf8'), 'existing target')
  assert.equal(readdirSync(dir).some((name) => name.startsWith('.aimlab-download-')), false)
  downloadExit = 0
  assert.equal((await ssh.transfer(keyResource.id, input)).bytes, 'complete payload'.length)
  assert.equal(readFileSync(original, 'utf8'), 'complete payload')
})

test('ControlMaster validates the staged upload size before replacing a remote file', async (t) => {
  const dir = tempDir(t)
  const commands: string[] = []
  let batch = ''
  mockOpenSsh(t, (args, process) => {
    assert.ok(args.includes('ProxyCommand=/bin/false'))
    if (args.includes('-O')) { process.finish(0); return }
    if (args.includes('-b')) {
      process.child.stdin.setEncoding('utf8').on('data', (data: string) => { batch += data })
      process.child.stdin.on('end', () => process.finish(0))
      return
    }
    const command = args.at(-1) ?? ''
    commands.push(command)
    if (command.includes('AIMLAB_TARGET_DIRECTORY')) process.finish(0, 'AIMLAB_TARGET_FILE\n')
    else process.finish(command.startsWith('test ') ? 1 : 0)
  })
  const file = join(dir, 'upload.bin')
  writeFileSync(file, 'fixture')
  const ssh = makeSshManager(dir)
  await assert.rejects(ssh.transfer(keyResource.id, { direction: 'upload', localPath: file, remotePath: '~/existing.bin' }), /validation or replacement failed/)
  assert.match(batch, /^put ".*upload\.bin" "~\/\.aimlab-upload-[\da-f-]+"\n$/)
  assert.match(commands.find((line) => line.startsWith('test ')) ?? '', /^test "\$\(wc -c < .*\.aimlab-upload-.*\)" -eq 7 && test ! -d .* && mv -f -- .*existing\.bin'$/)
  assert.match(commands.at(-1) ?? '', /^rm -f -- .+\.aimlab-upload-/)
})

test('existing upload and download directories keep the source file name', async (t) => {
  for (const shellEnabled of [true, false]) {
    await t.test(shellEnabled ? 'shell and SFTP' : 'SFTP-only upload', async (t) => {
      const root = tempDir(t)
      const commands: string[] = []
      const batches: string[] = []
      mockOpenSsh(t, (args, process) => {
        if (args.includes('-O')) { process.finish(0); return }
        if (args.includes('-b')) {
          let batch = ''
          process.child.stdin.setEncoding('utf8').on('data', (data: string) => { batch += data })
          process.child.stdin.on('end', () => {
            batches.push(batch)
            process.finish(batch.startsWith('get ') ? 1 : 0)
          })
          return
        }
        const command = args.at(-1) ?? ''
        commands.push(command)
        if (command.includes('AIMLAB_TARGET_DIRECTORY')) {
          process.finish(shellEnabled ? 0 : 255, shellEnabled ? 'AIMLAB_TARGET_DIRECTORY\n' : '')
        } else if (command.startsWith('cat -- ')) process.finish(0, 'download payload')
        else process.finish(0)
      })
      const local = join(root, 'incoming')
      mkdirSync(local)
      const source = join(root, 'sample.bin')
      writeFileSync(source, 'upload payload')
      const ssh = makeSshManager(root)
      await ssh.transfer(keyResource.id, { direction: 'upload', localPath: source, remotePath: '~/input files' })
      assert.match(batches.find((batch) => batch.startsWith('put ')) ?? '', /"~\/input files\/\.aimlab-upload-[\da-f-]+"\n$/)
      if (shellEnabled) {
        assert.match(commands.find((line) => line.startsWith('test ')) ?? '', /mv -f -- .*input files\/sample\.bin'/)
        await ssh.transfer(keyResource.id, { direction: 'download', localPath: local, remotePath: '~/output/returned.bin' })
        assert.deepEqual(readdirSync(local), ['returned.bin'])
        assert.equal(readFileSync(join(local, 'returned.bin'), 'utf8'), 'download payload')
      } else {
        assert.equal(batches[0], 'cd "~/input files"\n')
        assert.match(batches.at(-1) ?? '', /^rename .* "~\/input files\/sample\.bin"\n$/)
      }
    })
  }
})

test('WSL master and relay use translated drive-qualified key paths', () => {
  assert.ok(keyResource.ssh)
  const config = { ...keyResource.ssh, identityFile: 'C:\\Users\\fixture\\my key' }
  const muxArgs = buildControlMasterArgs(config, '/tmp/fixture.sock', 'wsl_controlmaster')
  assert.equal(muxArgs[muxArgs.indexOf('-i') + 1], '/mnt/c/Users/fixture/my key')
  assert.equal(buildControlMasterArgs(config, '/tmp/fixture.sock').includes(config.identityFile), true)

  let relayArgs: string[] = []
  const relay = openWinRelay((_file, args) => {
    relayArgs = args
    return { onData() {}, onExit() {}, resize() {}, write() {}, kill() {} }
  }, config, () => {}, () => {}, { useWsl: true })
  try { assert.equal(relayArgs[relayArgs.indexOf('-i') + 1], '/mnt/c/Users/fixture/my key') }
  finally { relay.close() }
})

test('terminal snapshot contains immediate login output, and duplicate clicks reuse the login', async (t) => {
  const events: AimlabEvent[] = []
  const resource = { ...keyResource, ssh: { ...keyResource.ssh!, authMode: 'interactive_2fa', bastionMenu: true } } as const
  let spawns = 0
  const pty: PtySpawner = () => {
    spawns += 1
    return { onData(cb) { cb('Password: ') }, onExit() {}, resize() {}, write() {}, kill() {} }
  }
  const ssh = makeSshManager(tempDir(t), resource, (event) => events.push(event))
  const terminals = new TerminalPool(ssh, (event) => events.push(event), { platform: 'win32', hasWsl: false, nativePty: pty })
  const first = await terminals.open({ kind: 'ssh-login', resourceId: resource.id })
  const second = await terminals.open({ kind: 'ssh-login', resourceId: resource.id })
  assert.equal(spawns, 1)
  assert.equal(second.termId, first.termId)
  assert.match(first.buffer, /^Password: /)
  assert.equal(first.outputOffset, first.buffer.length)
  assert.equal((await ssh.checkAlive(resource.id)).state, 'authenticating')
  // ConPTY can take time to deliver an exit after kill. The terminal is already unusable.
  await ssh.disconnect(resource.id)
  assert.equal(terminals.list()[0].alive, false)
  await assert.rejects(terminals.open({ kind: 'ssh-login', resourceId: resource.id }), /退避/)
  terminals.close(first.termId)
  const output = events.find((event) => event.type === 'terminal.data')
  assert.equal(output?.offset, 0)
  assert.equal(output?.data, first.buffer)
})

test('relay handoff ignores an expired proof, shares startup, and rejects corrupted downloads before replacement', async (t) => {
  const dir = tempDir(t)
  const target = join(dir, 'destination.bin')
  writeFileSync(target, 'original')
  let receive!: (data: string) => void
  const writes: string[] = []
  let nonce = ''
  let seq = 0
  let corrupt = true
  const frame = (...body: unknown[]) => receive(`__AML_R_${nonce}__:${JSON.stringify([++seq, ...body])}:__AML_E__\r\n`)
  const relay = openWinRelay(() => ({
    resize() {}, kill() {}, onExit() {}, onData(fn) { receive = fn },
    write(line) {
      writes.push(line)
      const bootstrap = /aimlab-relay ([a-f0-9]{32})/.exec(line)
      if (bootstrap) nonce = bootstrap[1]
      const payload = /^\d+:\.:\d+:(.+)\n$/.exec(line)
      if (!payload) return
      const [op, id, offset] = JSON.parse(Buffer.from(payload[1], 'base64').toString())
      if (op === 'ping') queueMicrotask(() => frame('pong', id))
      if (op === 'fget') frame('fready', id)
      if (op === 'fnext' && offset === 0) {
        frame('data', id, Buffer.from('new').toString('base64'))
        frame('fmore', id, 3)
      } else if (op === 'fnext') {
        frame('fdone', id, offset, createHash('sha256').update(corrupt ? 'bad' : 'new').digest('hex'))
      }
    },
  }), keyResource.ssh!, () => {}, () => {})
  t.after(() => relay.close())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const proof = (line: string) => line.match(/'(__AML_SH_\w+)' '(\w+__)'/)!.slice(1).join('')
  const expired = relay.confirmAuthenticated()
  t.mock.timers.tick(4500)
  assert.equal(await expired, false)
  const retry = Promise.all([relay.confirmAuthenticated(), relay.confirmAuthenticated()])
  assert.equal(writes.length, 2)
  assert.notEqual(proof(writes[0]), proof(writes[1]))
  receive(proof(writes[0]))
  await assert.rejects(relay.startRelay(), /authentication required/)
  receive(proof(writes[1]))
  assert.deepEqual(await retry, [true, true])
  const ready = Promise.all([relay.startRelay(), relay.startRelay()])
  assert.equal(writes.filter(line => line.includes('aimlab-relay ')).length, 1)
  frame('ready', nonce)
  await ready
  t.mock.timers.reset()
  const at = performance.now() + 60_000
  t.mock.method(performance, 'now', () => at)
  const count = writes.length
  await Promise.all([relay.check(), relay.check(), relay.check()])
  assert.equal(writes.length, count + 1)
  await assert.rejects(relay.getFile('remote', target), /integrity/)
  assert.equal(readFileSync(target, 'utf8'), 'original')
  corrupt = false
  await relay.getFile('remote', target)
  assert.equal(readFileSync(target, 'utf8'), 'new')
  assert.deepEqual(readdirSync(dir), ['destination.bin'])
})

test('Windows SSH without native ConPTY fails before altering the connection status', async (t) => {
  const resource = { ...keyResource, ssh: { ...keyResource.ssh!, bastionMenu: true } }
  const ssh = makeSshManager(tempDir(t), resource)
  const terminals = new TerminalPool(ssh, () => {}, { platform: 'win32', hasWsl: false, nativePty: null })
  await assert.rejects(terminals.open({ kind: 'ssh-login', resourceId: resource.id }), /Windows OpenSSH.*ConPTY/)
  assert.equal(ssh.getStatus(resource.id).state, 'disconnected')
  assert.deepEqual(terminals.list(), [])
})

function relayResource(id: string, config: Partial<NonNullable<ResourceRecord['ssh']>> = {}): ResourceRecord {
  return { ...keyResource, id, ssh: { ...keyResource.ssh!, bastionMenu: true, ...config } }
}

function relayManager(dataDir: string, resources: ResourceRecord[]): SshManager {
  const db = { dataDir, getResource: (id: string) => resources.find((resource) => resource.id === id) } as unknown as StateDatabase
  return new SshManager(db, () => {})
}

function pauseRelayOperation() {
  let resume!: () => void
  const paused = new Promise<void>((resolve) => { resume = resolve })
  return { paused, resume }
}

function readyRelay(ops: Partial<WinRelaySession>): WinRelaySession {
  return {
    writeAuth() {},
    resizeAuth() {},
    confirmAuthenticated: async () => true,
    startRelay: async () => {},
    isReady: () => true,
    isClosed: () => false,
    check: async () => {},
    exec: async () => { throw new Error('Unexpected remote shell probe') },
    putStream: async () => { throw new Error('Unexpected stream upload') },
    putFile: async () => { throw new Error('Unexpected upload') },
    getFile: async () => { throw new Error('Unexpected download') },
    openShell: async () => { throw new Error('Unexpected shell channel') },
    close() {},
    onExit() {},
    ...ops,
  }
}

test('Windows relay limits overlapping logins and backs off failed logins per SSH endpoint', async (t) => {
  for (const jump of [false, true]) {
    await t.test(jump ? 'first jump host' : 'direct host', async (t) => {
      let now = Date.now()
      t.mock.method(Date, 'now', () => now)
      const identityFile = 'C:\\Users\\fixture\\private key'
      const first = relayResource('first', jump
        ? { host: 'target-a.invalid', proxyJump: 'one@BASTION.invalid.:2222,next.invalid', identityFile }
        : { host: 'BASTION.invalid.', port: 2222, identityFile })
      const second = relayResource('second', jump
        ? { host: 'target-b.invalid', proxyJump: 'two@bastion.invalid:2222' }
        : { host: 'bastion.invalid', port: 2222, username: 'other-user' })
      const independent = relayResource('independent', jump
        ? { host: 'target-c.invalid', proxyJump: 'two@bastion.invalid:2223' }
        : { host: 'bastion.invalid', port: 2223 })
      const launches: Array<{ program: string; args: string[]; exit: (code: number) => void }> = []
      const nativePty: PtySpawner = (program, args) => {
        const launch = { program, args, exit: (_code: number) => {} }
        launches.push(launch)
        return {
          onData() {},
          onExit(callback) { launch.exit = (exitCode) => callback({ exitCode }) },
          resize() {},
          write() {},
          kill() {},
        }
      }
      mockOpenSsh(t, (args, process) => {
        process.finish(255)
        assert.fail(`Unexpected child process: ${args.join(' ')}`)
      })
      const ssh = relayManager(tempDir(t), [first, second, independent])
      const terminals = new TerminalPool(ssh, () => {}, { platform: 'win32', hasWsl: true, nativePty })
      t.after(() => { for (const terminal of terminals.list()) terminals.close(terminal.termId) })
      const open = (resource: ResourceRecord) => terminals.open({ kind: 'ssh-login', resourceId: resource.id })

      await open(first)
      assert.equal(launches.length, 1)
      assert.match(launches[0].program, /(?:^|[\\/])ssh(?:\.exe)?$/i)
      assert.equal(launches[0].args[launches[0].args.indexOf('-i') + 1], identityFile)
      await assert.rejects(open(second), /正在进行或处于退避/)
      assert.equal(launches.length, 1)
      await open(independent)
      assert.equal(launches.length, 2)

      let login = launches[0]
      for (const delay of [15, 30, 60, 120, 120]) {
        login.exit(255)
        now += delay * 1000 - 1
        const count: number = launches.length
        await assert.rejects(open(second), /正在进行或处于退避/)
        assert.equal(launches.length, count)
        now += 1
        await open(second)
        assert.equal(launches.length, count + 1)
        login = launches.at(-1)!
      }
      terminals.close((await open(second)).termId)
      const count = launches.length
      now += 2_999
      await assert.rejects(open(first), /正在进行或处于退避/)
      assert.equal(launches.length, count)
      now += 1
      await open(first)
      assert.equal(launches.length, count + 1)
    })
  }
})

test('Windows relay status, background commands, and transfers never start a disconnected key login', async (t) => {
  const launches: string[][] = []
  mockOpenSsh(t, (args, process) => { launches.push(args); process.finish(255) })
  const dir = tempDir(t)
  const resource = relayResource('disconnected')
  const ssh = relayManager(dir, [resource])
  const localPath = join(dir, 'sample.bin')
  writeFileSync(localPath, 'fixture')

  const statuses = await Promise.all(Array.from({ length: 5 }, () => ssh.checkAlive(resource.id, { autoConnect: false })))
  assert.ok(statuses.every((status) => status.state === 'disconnected' && status.transportMode === 'win_relay'))
  await assert.rejects(ssh.exec(resource.id, 'synthetic-poll', { autoConnect: false }), /not connected|尚未登录/)
  await assert.rejects(ssh.transfer(resource.id, { direction: 'upload', localPath, remotePath: '~/sample.bin' }), /not connected/)
  assert.deepEqual(launches, [])
})

test('a missing SSH configuration or deleted resource cannot report a connected local machine', async (t) => {
  const ssh = relayManager(tempDir(t), [{ ...keyResource, ssh: undefined }])
  assert.notEqual(ssh.getStatus('deleted').state, 'connected')
  assert.notEqual((await ssh.checkAlive(keyResource.id)).state, 'connected')
})

test('a failed native liveness check is shared and stops file transfer until the relay responds', async (t) => {
  const dir = tempDir(t)
  const resource = relayResource('idle')
  const ssh = relayManager(dir, [resource])
  let healthy = false
  let checks = 0
  let transfers = 0
  const relay = readyRelay({
    async check() { checks++; if (!healthy) throw new Error('ping timeout') },
    async getFile() { transfers++; return { bytes: 7 } },
  })
  t.mock.method(ssh, 'getRelay', () => relay)
  const statuses = await Promise.all([ssh.checkAlive(resource.id, { autoConnect: false }), ssh.checkAlive(resource.id)])
  assert.ok(statuses.every(status => status.state === 'disconnected'))
  assert.equal(checks, 1)
  const download = () => ssh.transfer(resource.id, { direction: 'download', remotePath: 'result', localPath: dir })
  await assert.rejects(download(), /ping timeout/)
  assert.equal(transfers, 0)
  healthy = true
  await download()
  assert.equal(transfers, 1)
})

test('Windows commands and shells cannot cross a reconnect while queued or checking liveness', async (t) => {
  const resource = relayResource('commands')
  const ssh = relayManager(tempDir(t), [resource])
  const terminals = new TerminalPool(ssh, () => {}, { nativePty: null })
  const calls: string[] = []
  const hold = pauseRelayOperation()
  const result = { exitCode: 0, stdout: 'ok', stderr: '' }
  let relay = readyRelay({ async exec(command) {
    calls.push(command)
    await hold.paused
    return result
  } })
  t.mock.method(ssh, 'getRelay', () => relay)
  const background = (cmd: string) => ssh.exec(resource.id, cmd, { autoConnect: false })
  const started = background('running')
  const queued = background('queued')
  await setImmediate()
  assert.deepEqual(calls, ['running'])
  const pending = Promise.allSettled([
    queued, ssh.exec(resource.id, 'foreground'), terminals.open({ kind: 'ssh-shell', resourceId: resource.id }),
  ])
  const disconnected = ssh.disconnect(resource.id)
  relay = readyRelay({
    async exec(command) { calls.push(command); return result },
    async openShell() { calls.push('shell'); throw new Error('wrong shell') },
  })
  hold.resume()
  await disconnected
  await started
  const outcomes = await pending
  assert.deepEqual(calls, ['running'])
  assert.ok(outcomes.every(({ status }) => status === 'rejected'))
  assert.equal((await background('fresh')).stdout, 'ok')
  assert.deepEqual(calls, ['running', 'fresh'])
})

test('Windows relay serializes transfers on one authenticated session and forwards the original destination', async (t) => {
  const dir = tempDir(t)
  const localPath = join(dir, 'sample.bin')
  writeFileSync(localPath, 'fixture')
  const first = relayResource('first')
  const second = relayResource('second')
  const ssh = relayManager(dir, [first, second])
  const hold = pauseRelayOperation()
  const calls: string[] = []
  const putFile: WinRelaySession['putFile'] = async (_local, remote, _timeout, beforeCommit) => {
    calls.push(remote)
    if (remote === '~/input files') await hold.paused
    if (remote === '~/failed.bin') throw new Error('rejected upload')
    beforeCommit?.()
    return { bytes: 7 }
  }
  const relays = new Map([
    [first.id, readyRelay({ putFile })],
    [second.id, readyRelay({ putFile })],
  ])
  t.mock.method(ssh, 'getRelay', (id: string) => relays.get(id))
  const upload = (id: string, remotePath: string) => ssh.transfer(id, { direction: 'upload', localPath, remotePath })
  const started = upload(first.id, '~/input files')
  const failed = assert.rejects(upload(first.id, '~/failed.bin'), /rejected upload/)
  const queued = upload(first.id, '~/second.bin')
  const independent = upload(second.id, '~/independent.bin')
  const all = Promise.all([started, failed, queued, independent])
  try {
    assert.deepEqual(await independent, { ok: true, bytes: 7, method: 'relay-native-stream' })
    assert.deepEqual(calls, ['~/input files', '~/independent.bin'])
  } finally {
    hold.resume()
  }
  await all
  assert.deepEqual(calls, ['~/input files', '~/independent.bin', '~/failed.bin', '~/second.bin'])
})

test('Windows relay rejects active and queued transfers after disconnect or profile replacement', async (t) => {
  for (const direction of ['upload', 'download'] as const) {
    for (const change of ['disconnect', 'profile edit'] as const) {
      await t.test(`${direction} after ${change}`, async (t) => {
        const dir = tempDir(t)
        const resource = relayResource('transferring')
        const resources = [resource]
        const ssh = relayManager(dir, resources)
        const localPath = join(dir, 'sample.bin')
        writeFileSync(localPath, 'original')
        const started = pauseRelayOperation()
        const hold = pauseRelayOperation()
        const calls: string[] = []
        const published: string[] = []
        const receive = async (remote: string, beforeCommit?: () => void) => {
          calls.push(remote)
          if (remote === '~/first.bin') {
            started.resume()
            await hold.paused
          }
          beforeCommit?.()
          published.push(remote)
          if (direction === 'download') writeFileSync(localPath, 'replacement')
          return { bytes: 11 }
        }
        let relay = readyRelay({
          putFile: (_local, remote, _timeout, beforeCommit) => receive(remote, beforeCommit),
          getFile: (remote, _local, _timeout, beforeCommit) => receive(remote, beforeCommit),
        })
        t.mock.method(ssh, 'getRelay', () => relay)

        const transfer = (remotePath: string) => ssh.transfer(resource.id, { direction, localPath, remotePath })
        const active = transfer('~/first.bin')
        const queued = transfer('~/queued.bin')
        const rejected = Promise.allSettled([active, queued])
        // Race against a failure in setup so the fixture cannot hang on a regression.
        await Promise.race([started.paused, active])
        try {
          if (change === 'disconnect') {
            await ssh.disconnect(resource.id)
            relay = readyRelay({})
          } else {
            resources[0] = relayResource(resource.id, { host: 'new-host.invalid' })
          }
        } finally {
          hold.resume()
        }
        for (const outcome of await rejected) {
          assert.equal(outcome.status, 'rejected')
          assert.match(String(outcome.reason), /连接已断开或配置已更改/)
        }
        assert.deepEqual(calls, ['~/first.bin'])
        assert.deepEqual(published, [])
        assert.equal(readFileSync(localPath, 'utf8'), 'original')
      })
    }
  }
})
