import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAimlabSkillProvider, saveUserSkill } from '../src/host/skill-provider.ts'

test('skill retrieval honors the source of a selected candidate with a shared name', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aml-skill-source-'))
  const previous = process.env.AIMLAB_DATA_DIR
  process.env.AIMLAB_DATA_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.AIMLAB_DATA_DIR
    else process.env.AIMLAB_DATA_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  saveUserSkill({ name: 'aimlab-core', description: 'Fixture', content: 'User fixture marker', kind: 'tool' })
  const provider = createAimlabSkillProvider(() => true)
  const candidates = (await provider.list()).filter((candidate) => candidate.name === 'aimlab-core')
  const user = candidates.find((candidate) => candidate.source === 'user')
  const bundled = candidates.find((candidate) => candidate.source === 'bundled')
  assert.ok(user)
  assert.ok(bundled)
  assert.equal((await provider.get(user))?.content.includes('User fixture marker'), true)
  assert.equal((await provider.get(bundled))?.source, 'bundled')
})
