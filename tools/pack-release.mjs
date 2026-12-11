import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildClientBundle } from './build-client.mjs'

function runNodeScript(args, cwd) {
  return execFileSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function runPack(cwd, releaseDir) {
  const dshPnpm = join(
    process.env.USERPROFILE || process.env.HOME || '',
    '.dsh',
    'dsh-runtimes',
    'dsh-primary-runtime',
    'dependencies',
    'pnpm',
    'bin',
    'pnpm.cjs',
  )
  if (existsSync(dshPnpm)) {
    return execFileSync(process.execPath, [dshPnpm, 'pack', '--pack-destination', releaseDir], {
      cwd,
      encoding: 'utf8',
    })
  }
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe'
    return execFileSync(comspec, ['/d', '/s', '/c', 'pnpm.cmd', 'pack', '--pack-destination', releaseDir], {
      cwd,
      encoding: 'utf8',
    })
  }
  return execFileSync('pnpm', ['pack', '--pack-destination', releaseDir], {
    cwd,
    encoding: 'utf8',
  })
}

function main() {
  const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const releaseDir = join(pkgDir, 'release')
  const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const tscBin = join(pkgDir, 'node_modules', 'typescript', 'bin', 'tsc')

  runNodeScript([tscBin, '--noEmit'], pkgDir)
  runNodeScript([tscBin, '-p', 'tsconfig.client.json', '--noEmit'], pkgDir)
  runNodeScript([tscBin, '-p', 'tsconfig.build.json'], pkgDir)
  buildClientBundle({ pkgDir })
  runNodeScript(['--test', 'tests/**/*.test.ts'], pkgDir)

  mkdirSync(releaseDir, { recursive: true })
  const packOut = runPack(pkgDir, releaseDir).trim()
  const lines = packOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const expectedName = `${manifest.name}-${manifest.version}.tgz`
  const tgzName = lines.find((l) => l.endsWith('.tgz'))
  const tgzPath = tgzName ? resolve(pkgDir, tgzName) : resolve(releaseDir, expectedName)

  if (!existsSync(tgzPath)) {
    throw new Error(`Expected packed tarball not found: ${tgzPath}`)
  }

  const bytes = readFileSync(tgzPath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const sha256Path = `${tgzPath}.sha256`
  writeFileSync(sha256Path, `${sha256}  ${expectedName}\n`, 'utf8')

  const stat = statSync(tgzPath)
  console.log(JSON.stringify({
    name: manifest.name,
    version: manifest.version,
    tgzPath,
    sha256Path,
    sha256,
    sizeBytes: stat.size,
  }, null, 2))
}

main()
