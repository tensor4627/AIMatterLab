import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { DshSkillCandidate, DshSkillDefinition, DshSkillProvider } from './dsh-types.ts'

export const AIMLAB_SKILL_PROVIDER_NAME = 'aimatterlab'
const SKILLS_DIR_PATH = fileURLToPath(new URL('../../skills/', import.meta.url))
const RESOURCE_BASE = { kind: 'directory', path: SKILLS_DIR_PATH } as const
const INVOCATION = { modelInvocable: true, userInvocable: true } as const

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
    description: 'Slurm / LSF 集群提交、原生 DAG 依赖接续、状态同步与 unknown 核对规范。',
    fileUrl: new URL('../../skills/hpc-schedulers/SKILL.md', import.meta.url),
  },
]

const CANDIDATES: readonly DshSkillCandidate[] = SKILL_SPECS.map((spec) => ({
  name: spec.name,
  description: spec.description,
  invocation: INVOCATION,
  provider: AIMLAB_SKILL_PROVIDER_NAME,
  source: 'bundled',
  resourceBase: RESOURCE_BASE,
  rank: 650,
  locator: spec.fileUrl,
}))

export function getBundledSkillList(): readonly { readonly name: string; readonly description: string }[] {
  return SKILL_SPECS.map(({ name, description }) => ({ name, description }))
}

export function createAimlabSkillProvider(): DshSkillProvider {
  const byName = new Map(SKILL_SPECS.map((s) => [s.name, s]))
  return {
    name: AIMLAB_SKILL_PROVIDER_NAME,
    list: () => Promise.resolve(CANDIDATES),
    async get(candidate: DshSkillCandidate): Promise<DshSkillDefinition> {
      const spec = byName.get(candidate.name)
      if (!spec) throw new Error(`Unknown AIMatterLab skill: ${candidate.name}`)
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
    },
  }
}
