#!/usr/bin/env node
import { parseArgs } from 'node:util'

const repo = 'tensor4627/AIMatterLab'
const api = 'https://api.github.com/repos/' + repo + '/releases'
const stable = /^dsh-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function versionParts(tag) {
  const match = typeof tag === 'string' && stable.exec(tag)
  if (!match) return null
  const parts = match.slice(1).map(Number)
  return parts.every(Number.isSafeInteger) ? parts : null
}

function published(row) {
  if (row?.draft !== false || row.prerelease !== false ||
      typeof row.published_at !== 'string' || !Number.isFinite(Date.parse(row.published_at))) return null
  return versionParts(row.tag_name)
}

function result(tag) {
  return tag
    ? { tag, version: tag.slice('dsh-v'.length), url: 'https://github.com/' + repo + '/releases/tag/' + tag }
    : { tag: '', version: '', url: '' }
}

export async function discoverPluginRelease({ tag, token = process.env.GH_TOKEN, request = fetch } = {}) {
  if (tag !== undefined && !versionParts(tag)) throw Error('Expected a stable plugin tag dsh-vX.Y.Z')
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10',
    'User-Agent': 'AIMatterLab-Full-release-check',
  }
  if (token) headers.Authorization = 'Bearer ' + token

  async function get(suffix) {
    // Keep credentials on the fixed API origin. Never echo remote bodies or transport errors.
    let response
    try {
      response = await request(api + suffix, {
        method: 'GET', headers, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30000),
      })
    } catch {
      throw Error('GitHub release lookup failed')
    }
    if (response.status !== 200) throw Error('GitHub Releases API returned HTTP ' + Number(response.status))
    try {
      return { data: await response.json(), link: response.headers.get('link') }
    } catch {
      throw Error('Invalid GitHub Releases API response')
    }
  }

  if (tag !== undefined) {
    const { data } = await get('/tags/' + tag)
    if (data?.tag_name !== tag || !published(data)) throw Error('The requested plugin release is not published and stable')
    return result(tag)
  }

  // The repository also ships the original desktop and Full. Release dates and
  // GitHub's "latest" marker do not determine the highest plugin version.
  let best
  let selected
  for (let page = 1; ; page++) {
    const { data, link } = await get('?per_page=100&page=' + page)
    if (!Array.isArray(data)) throw Error('Expected a GitHub release list')
    for (const row of data) {
      const parts = published(row)
      if (!parts) continue
      if (!best || (parts[0] - best[0] || parts[1] - best[1] || parts[2] - best[2]) > 0) {
        best = parts
        selected = row.tag_name
      }
    }
    // Use Link only as a continuation signal, never as a request destination.
    if (link ? !/\brel="next"/.test(link) : data.length < 100) break
  }
  return result(selected)
}

if (import.meta.main) {
  let tags
  try {
    tags = parseArgs({ options: { tag: { type: 'string', multiple: true } } }).values.tag ?? []
    if (tags.length > 1) throw Error()
  } catch {
    console.error('Usage: node tools/plugin-release.mjs [--tag dsh-vX.Y.Z]')
    process.exitCode = 1
  }
  if (!process.exitCode) {
    try {
      console.log(JSON.stringify(await discoverPluginRelease({ tag: tags[0] })))
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
