import type { SlurmOptions } from './types.ts'

// These control the submitted script, its identity, or how sbatch returns a receipt.
// Also reject their abbreviations, which long-option parsers may accept.
const reserved = [
  'array', 'chdir', 'workdir', 'comment', 'dependency', 'error', 'job-name', 'output',
  'parsable', 'wrap', 'qos', 'quiet', 'verbose', 'wait', 'test-only', 'help', 'usage',
  'version', 'clusters', 'requeue', 'uid', 'user', 'gid',
]
const dedicated = ['partition', 'account', 'time', 'cpus-per-task', 'gres']

function checkValue(name: string, value: unknown): asserts value is string {
  // Keep feature expressions and lists intact, without quoting or extra arguments.
  if (typeof value !== 'string' || value.startsWith('--') || !/^[a-zA-Z0-9_.,:+/=@&|!%*()\[\]^~-]+$/.test(value)) {
    throw new Error(`Slurm 参数 ${name} 需要单个非空值，不可含空白、引号或其他选项`)
  }
}

export function normalizeSlurmOptions(
  { qos, slurmOptions }: { qos?: unknown; slurmOptions?: unknown },
  { defaults = false } = {},
): SlurmOptions {
  const result: { qos?: string; slurmOptions?: Record<string, string | true> } = {}
  if (qos !== undefined) {
    checkValue('qos', qos)
    result.qos = qos
  }
  if (slurmOptions === undefined) return result
  if (!slurmOptions || typeof slurmOptions !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(slurmOptions))) {
    throw new Error('slurmOptions 必须是 Slurm 长选项名与值组成的对象')
  }
  result.slurmOptions = {}
  for (const [name, value] of Object.entries(slurmOptions)) {
    const option = name.replaceAll('_', '-')
    if (!/^[a-z][a-z0-9_-]*$/.test(name) || reserved.some((key) => key.startsWith(option))) {
      throw new Error(`slurmOptions 不支持该名称或插件托管参数 ${name}。QoS 请使用独立的 qos 字段`)
    }
    const field = dedicated.find((key) => key.startsWith(option))
    if (field && defaults) throw new Error(`请使用资源默认配置中的专属字段设置 Slurm 参数 ${field}`)
    if (field && field !== name) throw new Error(`请使用完整的 Slurm 选项名 ${field}`)
    if (value !== true || field) checkValue(name, value)
    result.slurmOptions[name] = value
  }
  return result
}
