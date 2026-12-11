import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveDefaultDataDir } from '../storage/db.ts'
import type { DshSkillCandidate, DshSkillDefinition, DshSkillProvider } from './dsh-types.ts'

export const AIMLAB_SKILL_PROVIDER_NAME = 'aimatterlab'
const SKILLS_DIR_PATH = fileURLToPath(new URL('../../skills/', import.meta.url))
const RESOURCE_BASE = { kind: 'directory', path: SKILLS_DIR_PATH } as const
const INVOCATION = { modelInvocable: true, userInvocable: true } as const

export type SavedSkillKind = 'cluster' | 'tool' | 'workflow'

interface SkillSpec {
  readonly name: string
  readonly description: string
  readonly fileUrl: URL
}

const SKILL_SPECS: readonly SkillSpec[] = [
  {
    name: 'aimlab-core',
    description: 'AIMatterLab 科学计算流程编排、确定形式参数生成、作业提交与科学严谨性总则。',
    fileUrl: new URL('../../skills/aimlab-core/SKILL.md', import.meta.url),
  },
  {
    name: 'aimlab-onboarding',
    description: 'AIMatterLab 新手引导式教程：分步介绍 9 个基础概念与「连接」「流程」「作业」核心用法。',
    fileUrl: new URL('../../skills/aimlab-onboarding/SKILL.md', import.meta.url),
  },
  {
    name: 'gpumd',
    description: 'GPUMD、GPU-Sampling、原生 NEB 与 NEP 势函数训练/评估输入语法与参数手册。',
    fileUrl: new URL('../../skills/gpumd/SKILL.md', import.meta.url),
  },
  {
    name: 'pygas',
    description: 'pyGAS CV 构建、Bias 目标环境校验、显式 AOTI 门禁与 WTMetaD/OPES 重加权手册。',
    fileUrl: new URL('../../skills/pygas/SKILL.md', import.meta.url),
  },
  {
    name: 'pydyn',
    description: 'PyDyn 分子动力学与增强采样（ps 单位、ASE 导出格式与位力要求）手册。',
    fileUrl: new URL('../../skills/pydyn/SKILL.md', import.meta.url),
  },
  {
    name: 'mlip-training',
    description: 'HotPP、HotHam 与 TorchNEP 机器学习势/哈密顿量训练、评估与导出手册。',
    fileUrl: new URL('../../skills/mlip-training/SKILL.md', import.meta.url),
  },
  {
    name: 'hpc-schedulers',
    description: 'Slurm / LSF 集群提交、原生 DAG 依赖接续、状态同步与未知作业排查规范。',
    fileUrl: new URL('../../skills/hpc-schedulers/SKILL.md', import.meta.url),
  },
]

const BUNDLED_CANDIDATES: readonly DshSkillCandidate[] = SKILL_SPECS.map((spec) => ({
  name: spec.name,
  description: spec.description,
  invocation: INVOCATION,
  provider: AIMLAB_SKILL_PROVIDER_NAME,
  source: 'bundled',
  resourceBase: RESOURCE_BASE,
  rank: 650,
  locator: spec.fileUrl,
}))

export interface UserSkillSummary {
  readonly name: string
  readonly description: string
  readonly kind: SavedSkillKind
  readonly filePath: string
  readonly source: 'user'
}

function getUserSkillsDir(): string {
  return join(resolveDefaultDataDir(), 'skills')
}

function sanitizeSkillName(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replaceAll(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!cleaned) throw new Error('skillName must contain at least one letter or digit')
  return cleaned
}

function parseUserSkillMeta(rawText: string, fallbackName: string): {
  readonly name: string
  readonly description: string
  readonly kind: SavedSkillKind
} {
  let name = fallbackName
  let description = `Saved AIMatterLab skill (${fallbackName})`
  let kind: SavedSkillKind = fallbackName.startsWith('cluster-') ? 'cluster' : 'tool'

  const match = rawText.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = line.match(/^([a-zA-Z_]+):\s*(.+)$/)
      if (!kv) continue
      const key = kv[1].trim()
      const val = kv[2].trim().replace(/^["']|["']$/g, '')
      if (key === 'name' && val) name = val
      else if (key === 'description' && val) description = val
      else if (key === 'kind' && (val === 'cluster' || val === 'tool' || val === 'workflow')) kind = val
    }
  }
  return { name, description, kind }
}

export function saveUserSkill(opts: {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly kind?: SavedSkillKind
}): { readonly name: string; readonly description: string; readonly kind: SavedSkillKind; readonly filePath: string } {
  const safeName = sanitizeSkillName(opts.name)
  const kind: SavedSkillKind = opts.kind ?? (safeName.startsWith('cluster-') ? 'cluster' : 'tool')
  const description = opts.description.trim() || `Saved AIMatterLab ${kind} skill (${safeName})`
  const body = opts.content.trim()
  if (!body) throw new Error('Skill content cannot be empty')

  const dir = getUserSkillsDir()
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, `${safeName}.md`)
  const fullText = body.startsWith('---')
    ? body + '\n'
    : `---\nname: ${safeName}\nkind: ${kind}\ndescription: ${description.replaceAll(/[\r\n]+/g, ' ')}\n---\n\n${body}\n`
  writeFileSync(filePath, fullText, 'utf8')
  return { name: safeName, description, kind, filePath }
}

export function listUserSkills(): UserSkillSummary[] {
  const dir = getUserSkillsDir()
  if (!existsSync(dir)) return []
  const out: UserSkillSummary[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const filePath = join(dir, entry.name)
    try {
      const rawText = readFileSync(filePath, 'utf8')
      const meta = parseUserSkillMeta(rawText, basename(entry.name, '.md'))
      out.push({ ...meta, filePath, source: 'user' })
    } catch {
      // Skip unreadable custom skill files
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export function getBundledSkillList(): readonly { readonly name: string; readonly description: string }[] {
  return SKILL_SPECS.map(({ name, description }) => ({ name, description }))
}

export function getAllSkillList(): ReadonlyArray<{
  readonly name: string
  readonly description: string
  readonly source: 'bundled' | 'user'
  readonly kind?: SavedSkillKind
}> {
  return [
    ...SKILL_SPECS.map(({ name, description }) => ({ name, description, source: 'bundled' as const })),
    ...listUserSkills().map(({ name, description, kind }) => ({ name, description, source: 'user' as const, kind })),
  ]
}

export function createAimlabSkillProvider(): DshSkillProvider {
  const byName = new Map(SKILL_SPECS.map((s) => [s.name, s]))
  return {
    name: AIMLAB_SKILL_PROVIDER_NAME,
    list: () => {
      const userCandidates: DshSkillCandidate[] = listUserSkills().map((u) => ({
        name: u.name,
        description: u.description,
        invocation: INVOCATION,
        provider: AIMLAB_SKILL_PROVIDER_NAME,
        source: 'user',
        resourceBase: { kind: 'directory', path: getUserSkillsDir() },
        rank: 700,
        locator: pathToFileURL(u.filePath),
      }))
      return Promise.resolve([...BUNDLED_CANDIDATES, ...userCandidates])
    },
    async get(candidate: DshSkillCandidate): Promise<DshSkillDefinition> {
      const spec = candidate.source === 'user' ? undefined : byName.get(candidate.name)
      if (spec) {
        const content = await readFile(spec.fileUrl, 'utf8')
        return {
          name: spec.name,
          description: spec.description,
          invocation: INVOCATION,
          provider: AIMLAB_SKILL_PROVIDER_NAME,
          source: 'bundled',
          resourceBase: RESOURCE_BASE,
          content,
        }
      }
      const user = listUserSkills().find((u) => u.name === candidate.name)
      if (!user) throw new Error(`Unknown AIMatterLab skill: ${candidate.name}`)
      const content = await readFile(user.filePath, 'utf8')
      return {
        name: user.name,
        description: user.description,
        invocation: INVOCATION,
        provider: AIMLAB_SKILL_PROVIDER_NAME,
        source: 'user',
        resourceBase: { kind: 'directory', path: getUserSkillsDir() },
        content,
      }
    },
  }
}
