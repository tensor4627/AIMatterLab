import type { SshConfig } from '../shared/types.ts'
import { toWslPath } from './paths.ts'

export function buildLoginArgs(ssh: SshConfig, client: 'windows' | 'wsl' | 'posix'): string[] {
  const isKey = ssh.authMode === 'key'
  const args = [
    '-o', `StrictHostKeyChecking=${isKey ? 'yes' : 'ask'}`,
    '-o', `BatchMode=${isKey ? 'yes' : 'no'}`,
    '-o', 'ConnectionAttempts=1',
    '-o', 'ConnectTimeout=15',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ]
  if (!isKey) args.push('-o', 'PreferredAuthentications=keyboard-interactive,password,publickey')
  const jump = ssh.proxyJump?.trim()
  if (jump) args.push('-J', jump)
  const identity = ssh.identityFile?.trim()
  if (identity) {
    if (isKey && client === 'windows') args.push('-o', 'IdentitiesOnly=yes')
    args.push('-i', client === 'wsl' ? toWslPath(identity) : identity)
  }
  args.push('-l', ssh.username, '-p', String(ssh.port), ssh.host)
  return args
}
