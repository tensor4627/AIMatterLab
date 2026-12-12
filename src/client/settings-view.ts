import type { ToolTemplate } from '../shared/types.ts'
import { clientApi, type ClientStoreState } from './api.ts'
import { ConnectionsView } from './connections-view.ts'
import { JobsView } from './jobs-view.ts'
import { h, React, useClientStore, type ClientContext } from './runtime.ts'

type AimlabCenterTab = 'settings' | 'jobs' | 'connections' | 'tools'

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
  const [tab, setTab] = React.useState<AimlabCenterTab>('settings')
  const [notice, setNotice] = React.useState<string | null>(null)

  const settings = snap.settings
  const isFullWorkspace = tab === 'jobs' || tab === 'connections'

  const updateSetting = async (patch: Record<string, unknown>) => {
    try {
      await clientApi.updateSettings(patch)
      setNotice('全局设置已保存')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  return h(
    'div',
    { className: `aml-center-page${isFullWorkspace ? ' is-full-workspace' : ''}` },
    h(
      'header',
      { className: 'aml-center-head' },
      h(
        'div',
        { className: 'aml-title-group' },
        h(AimlabLogoIcon, { size: 24 }),
        h(
          'div',
          null,
          h('h1', { className: 'aml-h1' }, 'AIMatterLab 控制中心'),
          h('div', { className: 'aml-muted' }, '计算流程、作业与资源管理'),
        ),
      ),
      h(
        'div',
        { className: 'aml-seg' },
        h('button', { type: 'button', className: tab === 'settings' ? 'is-active' : '', onClick: () => setTab('settings') }, '全局设置与状态'),
        h('button', { type: 'button', className: tab === 'jobs' ? 'is-active' : '', onClick: () => setTab('jobs') }, `作业 (${snap.jobs.length})`),
        h('button', { type: 'button', className: tab === 'connections' ? 'is-active' : '', onClick: () => setTab('connections') }, `连接 (${snap.resources.length})`),
        h('button', { type: 'button', className: tab === 'tools' ? 'is-active' : '', onClick: () => setTab('tools') }, '科学手册与工具模板'),
      ),
    ),
    notice ? h('div', { className: 'aml-notice' }, notice, h('button', { type: 'button', className: 'aml-btn-link', onClick: () => setNotice(null) }, '×')) : null,
    tab === 'jobs'
      ? h('div', { className: 'aml-center-embed' }, h(JobsView, { ctx, sessionId: '' }))
      : tab === 'connections'
        ? h('div', { className: 'aml-center-embed' }, h(ConnectionsView, { ctx, sessionId: '' }))
        : tab === 'settings'
      ? settings
        ? h(
            'div',
            { className: 'aml-center-grid aml-settings-grid' },
            h(
              'section',
              { className: 'aml-card' },
              h('div', { className: 'aml-card-head' }, h('strong', null, '调度与监视偏好')),
              h(
                'div',
                { className: 'aml-form-grid' },
                h(
                  'label',
                  null,
                  '默认计算资源',
                  h(
                    'select',
                    {
                      className: 'aml-input',
                      value: settings.defaultResourceId,
                      onChange: (e: { target: HTMLSelectElement }) => void updateSetting({ defaultResourceId: e.target.value }),
                    },
                    snap.resources.map((r) => h('option', { key: r.id, value: r.id }, r.name)),
                  ),
                ),
                h(
                  'label',
                  null,
                  '轮询间隔（秒）',
                  h('input', {
                    className: 'aml-input',
                    type: 'number',
                    min: 5,
                    value: String(settings.pollIntervalSec),
                    onChange: (e: { target: HTMLInputElement }) => void updateSetting({ pollIntervalSec: Math.max(5, Number(e.target.value) || 15) }),
                  }),
                ),
                h('span', { className: 'aml-muted aml-span-2' }, '同一资源合并查询。运行中最短 15 秒，排队中最短 30 秒，连接失败时自动延长间隔。'),
                h(
                  'label',
                  { className: 'aml-span-2 aml-check-row' },
                  h('input', {
                    type: 'checkbox',
                    checked: settings.notifyOnJobDone,
                    onChange: (e: { target: HTMLInputElement }) => void updateSetting({ notifyOnJobDone: e.target.checked }),
                  }),
                  h('span', null, '作业完成或发生异常时弹出通知提示'),
                ),
              ),
              h(
                'div',
                { className: 'aml-hint-box' },
                '在「连接」中配置队列、QoS 和探测超时。登录后可点「探测集群」查看 GPU、模块及 Conda 环境。',
              ),
            ),
            h(
              'section',
              { className: 'aml-card' },
              h(
                'div',
                { className: 'aml-card-head' },
                h('strong', null, '界面与阅读偏好'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'aml-btn aml-btn-ghost',
                    onClick: () =>
                      void updateSetting({
                        uiFontSize: 13,
                        terminalFontSize: 13,
                        defaultFlowLayout: 'graph',
                        logTailLines: 200,
                      }),
                  },
                  '恢复默认样式',
                ),
              ),
              h(
                'div',
                { className: 'aml-form-grid' },
                h(
                  'label',
                  null,
                  '界面字体',
                  h(
                    'div',
                    { className: 'aml-range-row' },
                    h('input', {
                      type: 'range',
                      min: 11,
                      max: 18,
                      step: 1,
                      value: String(settings.uiFontSize),
                      onChange: (e: { target: HTMLInputElement }) => void updateSetting({ uiFontSize: Number(e.target.value) }),
                    }),
                    h('span', { className: 'aml-range-val' }, `${settings.uiFontSize} px`),
                  ),
                ),
                h(
                  'label',
                  null,
                  '终端与日志字体',
                  h(
                    'div',
                    { className: 'aml-range-row' },
                    h('input', {
                      type: 'range',
                      min: 10,
                      max: 20,
                      step: 1,
                      value: String(settings.terminalFontSize),
                      onChange: (e: { target: HTMLInputElement }) => void updateSetting({ terminalFontSize: Number(e.target.value) }),
                    }),
                    h('span', { className: 'aml-range-val' }, `${settings.terminalFontSize} px`),
                  ),
                ),
                h(
                  'label',
                  null,
                  '「流程」默认展示',
                  h(
                    'select',
                    {
                      className: 'aml-input',
                      value: settings.defaultFlowLayout,
                      onChange: (e: { target: HTMLSelectElement }) => void updateSetting({ defaultFlowLayout: e.target.value }),
                    },
                    h('option', { value: 'graph' }, '流程图主视图'),
                    h('option', { value: 'overview' }, '横向参数总览'),
                  ),
                ),
                h(
                  'label',
                  null,
                  '日志默认加载行数',
                  h(
                    'select',
                    {
                      className: 'aml-input',
                      value: String(settings.logTailLines),
                      onChange: (e: { target: HTMLSelectElement }) => void updateSetting({ logTailLines: Number(e.target.value) }),
                    },
                    h('option', { value: '100' }, '100 行'),
                    h('option', { value: '200' }, '200 行'),
                    h('option', { value: '500' }, '500 行'),
                    h('option', { value: '1000' }, '1000 行'),
                  ),
                ),
              ),
              h('div', { className: 'aml-font-preview' },
                h('span', { className: 'aml-font-preview-label' }, '终端与日志预览'),
                h('samp', null, '$ tail run.log\n0O 1lI  -1.23e-04'),
              ),
            ),
            h(
              'section',
              { className: 'aml-card' },
              h('div', { className: 'aml-card-head' }, h('strong', null, '运行概览')),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '已登记计算资源'), h('strong', { className: 'aml-stat-val' }, String(snap.resources.length))),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '已载入计算流程'), h('strong', { className: 'aml-stat-val' }, String(snap.workflows.length))),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '全局作业记录'), h('strong', { className: 'aml-stat-val' }, String(snap.jobs.length))),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '可用手册与工具技能'), h('strong', { className: 'aml-stat-val' }, String(snap.skills.length))),
              h('div', { className: 'aml-hint-box' }, '从会话顶部进入「流程」「作业」或「连接」，也可用 /aimlab 查看状态。'),
            ),
          )
        : h(
            'section',
            { className: 'aml-card' },
            h('div', { className: 'aml-card-head' }, h('strong', null, '正在加载插件配置…')),
            h('div', { className: 'aml-muted' }, '正在向 DSH 宿主读取计算资源与全局设置。'),
          )
      : h(ToolCatalog, { skills: snap.skills, customTools: snap.customTools }),
  )
}

export function AimlabBundleConfig() {
  const snap = useClientStore()

  return h(
    'div',
    { className: 'aml-bundle-cfg' },
    h('div', { className: 'aml-bundle-cfg-head' }, h(AimlabLogoIcon, { size: 18 }), h('strong', null, 'AIMatterLab 科学计算插件')),
    h(
      'div',
      { className: 'aml-muted' },
      `计算资源 ${snap.resources.length} 个 · 作业 ${snap.jobs.length} 项 · 自动轮询基准 ${snap.settings?.pollIntervalSec ?? 15}s`,
    ),
  )
}
