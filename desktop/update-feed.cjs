'use strict'

const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { lstat } = require('node:fs/promises')
const { basename } = require('node:path')

const repository = 'tensor4627/AIMatterLab'
const releases = 'https://github.com/' + repository + '/releases'
const tag = 'dsh-full-v'
const stable = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/

function newer(left, right) {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0
}

// The repository's "latest" release belongs to a different program.
// Only consume published, stable Full tags. No feed URL comes from the API.
function selectRelease(rows, current, signed = false) {
  if (!stable.test(current) || !Array.isArray(rows)) throw Error('Invalid release list')
  let version = current
  let release
  for (const row of rows) {
    if (row?.draft !== false || row.prerelease !== false || !row.tag_name?.startsWith(tag)) continue
    const candidate = row.tag_name.slice(tag.length)
    if (!stable.test(candidate) || !newer(candidate, version)) continue
    version = candidate
    release = row
  }
  if (!release) return null
  const prefix = 'AIMatterLab-Full-' + version + '-win-x64'
  const assets = release.assets.filter(asset => asset.state === 'uploaded')
  const has = name => assets.find(file => file.name === name)
  const setup = has(prefix + '-setup.exe') || (!signed && has(prefix + '-unsigned-setup.exe'))
  if (!setup || !has('latest.yml') || !/^sha256:[a-f0-9]{64}$/.test(setup.digest) ||
      !Number.isSafeInteger(setup.size) || setup.size <= 0) throw Error('Incomplete release')
  return { version, signed, name: setup.name, size: setup.size, sha256: setup.digest.slice(7),
    releaseUrl: releases + '/tag/' + tag + version }
}

async function discover(fetch, current, signed) {
  const all = []
  for (let page = 1; page <= 5; page++) {
    const response = await fetch('https://api.github.com/repos/' + repository +
      '/releases?per_page=100&page=' + page, {
      method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
      headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) throw Error('Release API ' + response.status)
    const rows = await response.json()
    if (!Array.isArray(rows)) throw Error('Invalid release list')
    all.push(...rows)
    if (rows.length < 100) break
  }
  return selectRelease(all, current, signed)
}

function configureUpdater(updater) {
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false
  updater.disableWebInstaller = true
  updater.disableDifferentialDownload = false
  updater.allowDowngrade = false
  updater.allowPrerelease = false
  updater.logger = null
  return updater
}

function selectFeed(updater, version) {
  if (!stable.test(version)) throw Error('Unexpected version')
  updater.setFeedURL({ provider: 'generic', channel: 'latest', useMultipleRangeRequest: false,
    url: releases + '/download/' + tag + version + '/' })
  updater.allowDowngrade = false
}

function validateInfo(result, candidate) {
  const info = result?.updateInfo
  const file = info?.files?.[0]
  if (!result?.isUpdateAvailable || !result.cancellationToken || info.version !== candidate.version ||
      info.files?.length !== 1 || info.packages || (info.path && info.path !== candidate.name) ||
      !file || file.url !== candidate.name || file.size !== candidate.size || file.isAdminRightsRequired ||
      !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) || (info.sha512 && info.sha512 !== file.sha512)) {
    throw Error('Unexpected Windows update metadata')
  }
  return file.sha512
}

async function verifyInstaller(updater, candidate, file) {
  if (!file || file !== updater.installerPath || basename(file) !== candidate.name) throw Error('Unexpected cache path')
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size !== candidate.size) throw Error('Unexpected cached installer')
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  for await (const chunk of createReadStream(file)) {
    sha256.update(chunk)
    sha512.update(chunk)
  }
  if (sha256.digest('hex') !== candidate.sha256 || sha512.digest('base64') !== candidate.sha512) {
    throw Error('Update checksum mismatch')
  }
  // electron-updater skips its normal Authenticode step on pending cache hits.
  if (candidate.signed && await updater.verifySignature(file) !== null) throw Error('Unexpected publisher')
}

module.exports = { configureUpdater, selectFeed, selectRelease, validateInfo, verifyInstaller, discover }
