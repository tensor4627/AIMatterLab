import type { PluginSettings, ToolTemplate } from '../shared/types.ts'
import { clientApi, refreshBootstrap, type ClientStoreState } from './api.ts'
import { ConnectionsView } from './connections-view.ts'
import { JobsView } from './jobs-view.ts'
import { h, React, useClientStore, type ClientContext } from './runtime.ts'

type AimlabCenterTab = 'jobs' | 'connections' | 'tools'

const templateLabels: Record<ToolTemplate['category'], string> = {
  md: '分子动力学', sampling: '采样', neb: 'NEB', training: '训练', analysis: '分析', data: '数据', custom: '自定义',
}

function ToolCatalog({ skills, customTools }: Pick<ClientStoreState, 'skills' | 'customTools'>) {
  const [query, setQuery] = React.useState('')
  const [category, setCategory] = React.useState('')
  const entries = React.useMemo(() => [
    ...skills.map((sk) => ({
      key: `skill:${sk.name}`, name: sk.name, description: sk.description, alias: sk.kind,
      label: sk.source === 'user' ? (sk.kind === 'cluster' ? '集群手册' : sk.kind === 'workflow' ? '流程手册' : '工具手册') : '内置手册',
    })),
    ...customTools.map((tool) => ({
      key: `template:${tool.id}`, name: tool.name, description: tool.description, alias: `${tool.category} ${tool.id}`,
      label: `${templateLabels[tool.category] ?? tool.category}模板`,
    })),
  ], [skills, customTools])
  const categories = [...new Set(entries.map((entry) => entry.label))]
  const selected = categories.includes(category) ? category : ''
  const normalize = (s: string) => s.normalize('NFKC').toLowerCase()
  const terms = normalize(query).split(/\s+/).filter(Boolean)
  const visible = entries.filter(({ name, description, label, alias }) => {
    if (selected && label !== selected) return false
    const text = normalize([name, description, label, alias].join(' '))
    return terms.every((term) => text.includes(term))
  })
  return h(
    React.Fragment, null,
    h('div', { className: 'aml-catalog-filters', role: 'search', 'aria-label': '科学手册与工具模板' },
      h('input', {
        type: 'search', className: 'aml-input', value: query, 'aria-label': '搜索科学手册与工具模板',
        placeholder: '搜索名称、描述或分类', onChange: (e: { target: HTMLInputElement }) => setQuery(e.target.value),
      }),
      h('select', {
        className: 'aml-input', 'aria-label': '手册与模板分类', value: selected,
        onChange: (e: { target: HTMLSelectElement }) => setCategory(e.target.value),
      },
        h('option', { value: '' }, '全部分类'),
        categories.map((label) => h('option', { key: label, value: label }, label)),
      ),
      h('span', { className: 'aml-muted', role: 'status' }, `${visible.length} / ${entries.length} 项`),
      h('button', {
        type: 'button', className: 'aml-btn aml-btn-ghost', disabled: !query && !selected,
        onClick: () => { setQuery(''); setCategory('') },
      }, '重置筛选'),
    ),
    visible.length ? h('div', { className: 'aml-center-grid aml-catalog-grid' },
      visible.map((entry) => h('section', { key: entry.key, className: 'aml-card' },
        h('div', { className: 'aml-card-head' }, h('strong', null, entry.name), h('span', { className: 'aml-tag' }, entry.label)),
        h('p', { className: 'aml-muted' }, entry.description),
      )),
    ) : h('div', { className: 'aml-empty-state' },
      h('p', { className: 'aml-muted' }, entries.length ? '没有匹配项，请更换关键词或重置筛选。' : '暂无科学手册或工具模板。'),
    ),
  )
}

export function AimlabWorkflowIcon({ size = 18 }: { readonly size?: number }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true,
    className: 'aml-workflow-icon', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
  },
  h('path', { d: 'M7 12H10Q12 12 12 10V7Q12 5 14 5H16M10 12Q12 12 12 14V17Q12 19 14 19H16' }),
  h('rect', { x: 2, y: 9.5, width: 5, height: 5, rx: 1.5 }),
  h('rect', { x: 16, y: 2.5, width: 5, height: 5, rx: 1.5 }),
  h('rect', { x: 16, y: 16.5, width: 5, height: 5, rx: 1.5 }))
}

export function AimlabLogoIcon(props?: { readonly size?: number }) {
  const size = props?.size ?? 16
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '64 64 896 896',
      'aria-hidden': true,
      style: { display: 'block', flexShrink: 0 },
    },
    h('path', {
      fill: '#8468BE',
      d: 'M120 768.725 L320 244.275 L512 620.947 L704 244.275 L904 768.725 L832 749.45 L704 367.958 L548 706.08 L476 706.08 L374 469.154 L276 494.854 L192 749.45 Z',
    }),
    h('path', {
      fill: '#8468BE',
      d: 'M78 779.725 C259 705.725 417 683.725 512 683.725 C607 683.725 765 705.725 946 779.725 C757 730.725 615 708.725 512 708.725 C409 708.725 267 730.725 78 779.725 Z',
    }),
    h('path', {
      fill: '#FFFFFF',
      d: 'M320 244.275 L415.704 432.031 L229.588 481.359 Z',
    }),
    h('path', {
      fill: 'none',
      stroke: '#685C82',
      strokeWidth: 16,
      strokeLinejoin: 'miter',
      strokeMiterlimit: 6,
      d: 'M229.588 481.359 L320 244.275 L415.704 432.031',
    }),
    h('path', {
      fill: '#F2B54E',
      d: 'M512 344.625 C520 387.625 530 399.625 575 406.625 C530 413.625 520 425.625 512 468.625 C504 425.625 494 413.625 449 406.625 C494 399.625 504 387.625 512 344.625 Z',
    }),
  )
}

export function AimlabMainPage({ ctx }: { readonly ctx: ClientContext }) {
  const snap = useClientStore()
  const [tab, setTab] = React.useState<AimlabCenterTab>('tools')
  const switcher = (id: AimlabCenterTab, label: string) =>
    h('button', {
      type: 'button', className: tab === id ? 'is-active' : '', 'aria-pressed': tab === id,
      onClick: () => setTab(id),
    }, label)

  return h('div', { className: `aml-center-page aml-science${tab === 'tools' ? '' : ' is-full-workspace'}` },
    h('header', { className: 'aml-center-head' },
      h('div', { className: 'aml-title-group' },
        h(AimlabWorkflowIcon, { size: 32 }),
        h('div', null,
          h('h1', { className: 'aml-h1' }, '科学工作台'),
          snap.loaded ? h('div', { className: 'aml-muted' },
            `${snap.skills.length} 份手册 · ${snap.customTools.length} 个模板 · ${snap.workflows.length} 个流程`,
          ) : null,
        ),
        h('button', {
          type: 'button', className: 'aml-btn aml-btn-ghost',
          onClick: () => window.dispatchEvent(new CustomEvent('aimatterlab:settings', { detail: 'aimatterlab' })),
        }, '科学计算设置'),
      ),
      h('div', { className: 'aml-seg', role: 'group', 'aria-label': '工作台视图' },
        switcher('tools', '科学手册与工具模板'),
        switcher('jobs', snap.loaded ? `作业 (${snap.jobs.length})` : '作业'),
        switcher('connections', snap.loaded ? `连接 (${snap.resources.length})` : '连接'),
      ),
    ),
    snap.error ? loadError(snap.error) : null,
    !snap.loaded
      ? snap.error ? null : h('p', { role: 'status', className: 'aml-muted' }, '正在载入科学工作台…')
      : tab === 'tools'
        ? h(ToolCatalog, { skills: snap.skills, customTools: snap.customTools })
        : h('div', { className: 'aml-center-embed' },
            h(tab === 'jobs' ? JobsView : ConnectionsView, { ctx, sessionId: '' }),
          ),
  )
}

function loadError(message: string) {
  return h('div', { className: 'aml-science-error', role: 'alert' },
    h('span', null, `无法刷新科学计算数据。${message}`),
    h('button', { type: 'button', className: 'aml-btn aml-btn-ghost', onClick: () => void refreshBootstrap() }, '重试'),
  )
}

const displayDefaults = {
  uiFontSize: 13,
  terminalFontSize: 13,
  defaultFlowLayout: 'graph',
  logTailLines: 200,
} as const

// Each response carries the entire settings snapshot. Keep writes in user order,
// including when the user closes the dialog and immediately opens it again.
let settingsWrites = Promise.resolve()

export function AimlabSettingsSection() {
  const snap = useClientStore()
  const [pending, setPending] = React.useState<Partial<PluginSettings>>({})
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const [intervalDraft, setIntervalDraft] = React.useState<string | null>(null)

  if (!snap.settings) {
    return snap.error ? loadError(snap.error) : h('p', { className: 'aml-muted', role: 'status' }, '正在载入科学计算设置…')
  }
  const settings = { ...snap.settings, ...pending }
  const saving = Object.keys(pending).length > 0
  const save = (patch: Partial<PluginSettings>) => {
    setPending((current) => ({ ...current, ...patch }))
    setNotice('')
    setError('')
    settingsWrites = settingsWrites.then(async () => {
      try {
        await clientApi.updateSettings(patch)
        setNotice('已保存')
      } catch (err) {
        setError(`设置保存失败。${err instanceof Error ? err.message : String(err)}`)
      } finally {
        setPending((current) => {
          const next = { ...current }
          for (const key of Object.keys(patch) as (keyof PluginSettings)[]) delete next[key]
          return next
        })
      }
    })
  }

  const interval = Number(intervalDraft ?? settings.pollIntervalSec)
  const invalid = !Number.isInteger(interval) || interval < 5 || interval > 3600
  const commitInterval = () => {
    if (intervalDraft === null || invalid) return
    setIntervalDraft(null)
    if (interval !== settings.pollIntervalSec) save({ pollIntervalSec: interval })
  }
  const sizeField = (key: 'uiFontSize' | 'terminalFontSize', label: string, min: number, max: number) =>
    h('label', null, label,
      h('select', {
        className: 'aml-input', value: settings[key], disabled: pending[key] !== undefined,
        onChange: (e: { target: HTMLSelectElement }) => save({ [key]: Number(e.target.value) }),
      }, Array.from({ length: max - min + 1 }, (_, i) =>
        h('option', { key: min + i, value: min + i }, `${min + i} px`))),
    )
  const logLines = [...new Set([50, 100, 200, 500, 1000, 2000, settings.logTailLines])].sort((a, b) => a - b)
  const knownResource = snap.resources.some((r) => r.id === settings.defaultResourceId)

  return h('div', { className: 'aml-science-settings', 'data-aml-settings': 'science' },
    h('header', { className: 'aml-pref-heading' },
      h('h2', null, '科学计算'),
      h('span', { role: 'status', className: 'aml-muted' },
        saving ? '正在保存…' : invalid ? '轮询间隔未保存' : error ? '' : notice || '更改自动保存'),
    ),
    snap.error ? loadError(snap.error) : null,
    error ? h('div', { className: 'aml-science-error', role: 'alert' }, error) : null,
    h('section', { 'aria-label': '调度与监视' },
      h('h3', null, '调度与监视'),
      h('div', { className: 'aml-form-grid' },
        h('label', null, '默认计算资源',
          h('select', {
            className: 'aml-input', value: settings.defaultResourceId, disabled: pending.defaultResourceId !== undefined,
            onChange: (e: { target: HTMLSelectElement }) => save({ defaultResourceId: e.target.value }),
          },
            knownResource ? null : h('option', { disabled: true, value: settings.defaultResourceId }, '资源不可用，请重新选择'),
            snap.resources.map((r) => h('option', { key: r.id, value: r.id }, r.name)),
          ),
        ),
        h('label', null, '轮询间隔（秒）',
          h('input', {
            className: 'aml-input', type: 'number', min: 5, max: 3600, step: 1,
            value: intervalDraft ?? String(settings.pollIntervalSec), disabled: pending.pollIntervalSec !== undefined,
            'aria-invalid': invalid, 'aria-describedby': 'aml-interval-hint',
            onChange: (e: { target: HTMLInputElement }) => { setIntervalDraft(e.target.value); setNotice('') },
            onBlur: commitInterval,
            onKeyDown: (e: { key: string; currentTarget: HTMLInputElement; preventDefault: () => void; stopPropagation: () => void }) => {
              if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
              if (e.key === 'Escape' && intervalDraft !== null) {
                e.preventDefault()
                e.stopPropagation()
                setIntervalDraft(null)
              }
            },
          }),
        ),
      ),
      h('p', { id: 'aml-interval-hint', role: invalid ? 'alert' : undefined, className: invalid ? 'aml-err-text' : 'aml-muted' },
        invalid ? '请输入 5 到 3600 之间的整数，按 Esc 可恢复原值。'
          : '同一资源合并查询。运行中最短间隔 15 秒，排队中最短 30 秒。连接失败时自动延长。'),
      h('label', { className: 'aml-check-row' },
        h('input', {
          type: 'checkbox', checked: settings.notifyOnJobDone, disabled: pending.notifyOnJobDone !== undefined,
          onChange: (e: { target: HTMLInputElement }) => save({ notifyOnJobDone: e.target.checked }),
        }),
        '作业完成或异常时显示通知',
      ),
    ),
    h('section', { 'aria-label': '流程与阅读' },
      h('div', { className: 'aml-pref-heading' },
        h('h3', null, '流程与阅读'),
        h('button', {
          type: 'button', className: 'aml-btn-link', disabled: saving,
          onClick: () => save(displayDefaults),
        }, '恢复默认样式'),
      ),
      h('div', { className: 'aml-form-grid' },
        h('label', null, '「流程」默认展示',
          h('select', {
            className: 'aml-input', value: settings.defaultFlowLayout, disabled: pending.defaultFlowLayout !== undefined,
            onChange: (e: { target: HTMLSelectElement }) => save({ defaultFlowLayout: e.target.value === 'graph' ? 'graph' : 'overview' }),
          },
            h('option', { value: 'graph' }, '流程图主视图'),
            h('option', { value: 'overview' }, '横向参数总览'),
          ),
        ),
        h('label', null, '日志默认加载行数',
          h('select', {
            className: 'aml-input', value: settings.logTailLines, disabled: pending.logTailLines !== undefined,
            onChange: (e: { target: HTMLSelectElement }) => save({ logTailLines: Number(e.target.value) }),
          }, logLines.map((n) => h('option', { key: n, value: n }, `${n} 行`))),
        ),
        sizeField('uiFontSize', '科学工作台与流程字号', 11, 18),
        sizeField('terminalFontSize', '终端与日志字号', 10, 20),
      ),
      h('div', { className: 'aml-font-preview' },
        h('span', { className: 'aml-font-preview-label' }, '终端与日志预览'),
        h('samp', null, '$ tail run.log\n0O 1lI  -1.23e-04'),
      ),
    ),
  )
}
