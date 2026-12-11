import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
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
import { openWinRelay, type PtySpawner } from '../src/ssh/win-relay.ts'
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
  terminals.close(first.termId)
  const output = events.find((event) => event.type === 'terminal.data')
  assert.equal(output?.offset, 0)
  assert.equal(output?.data, first.buffer)
})

test('Windows SSH without native ConPTY fails before altering the connection status', async (t) => {
  const resource = { ...keyResource, ssh: { ...keyResource.ssh!, bastionMenu: true } }
  const ssh = makeSshManager(tempDir(t), resource)
  const terminals = new TerminalPool(ssh, () => {}, { platform: 'win32', hasWsl: false, nativePty: null })
  await assert.rejects(terminals.open({ kind: 'ssh-login', resourceId: resource.id }), /Windows OpenSSH.*ConPTY/)
  assert.equal(ssh.getStatus(resource.id).state, 'disconnected')
  assert.deepEqual(terminals.list(), [])
})
