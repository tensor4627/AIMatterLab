import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Keep both paths out of the PowerShell source, including paths with quotes or brackets.
const check = String.raw`
$ErrorActionPreference = 'Stop'
# A Node process launched from PowerShell 7 can inherit incompatible module paths.
$env:PSModulePath = "$PSHOME\Modules"
$results = foreach ($path in @($env:AML_VERIFY_INSTALLER, $env:AML_VERIFY_EXECUTABLE)) {
  $signature = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $path
  [pscustomobject]@{
    status = [string]$signature.Status
    thumbprint = [string]$signature.SignerCertificate.Thumbprint
  }
}
ConvertTo-Json -InputObject $results -Compress
`

export function verifyWindowsSignatures(installer, executable) {
  assert.equal(process.platform, 'win32', 'Authenticode verification requires Windows')
  const paths = [resolve(installer), resolve(executable)]
  for (const file of paths) assert.ok(lstatSync(file).isFile(), 'Expected regular file: ' + file)
  const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const output = execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', check], {
    env: { ...process.env, AML_VERIFY_INSTALLER: paths[0], AML_VERIFY_EXECUTABLE: paths[1] },
    windowsHide: true, encoding: 'utf8', timeout: 120000,
  })
  const signatures = JSON.parse(output)
  assert.ok(Array.isArray(signatures) && signatures.length === 2, 'Expected two Authenticode results')
  for (const [i, { status, thumbprint }] of signatures.entries()) {
    assert.equal(status, 'Valid', 'Authenticode ' + status + ' for ' + paths[i])
    assert.match(thumbprint, /^[0-9a-f]{40}$/i, 'Missing signing certificate for ' + paths[i])
  }
  assert.equal(signatures[0].thumbprint, signatures[1].thumbprint, 'Installer and application signers differ')
  return signatures[0].thumbprint
}
