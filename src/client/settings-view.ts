import { clientApi, getStoreSnapshot, subscribeStore } from './api.ts'
import { ConnectionsView } from './connections-view.ts'
import { JobsView } from './jobs-view.ts'
import { h, React, type ClientContext } from './runtime.ts'

export type AimlabCenterTab = 'settings' | 'jobs' | 'connections' | 'tools'

let requestedCenterTab: AimlabCenterTab | null = null
const centerTabListeners = new Set<() => void>()

export function openAimlabCenter(ctx: ClientContext | undefined, tab?: AimlabCenterTab): void {
  if (tab) {
    requestedCenterTab = tab
    for (const fn of centerTabListeners) fn()
  }
  if (ctx?.layout?.selectPanel) {
    ctx.layout.selectPanel('aimatterlab')
    return
  }
  ctx?.get?.<{ selectPanel?: (id: string) => void }>('layout')?.selectPanel?.('aimatterlab')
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

export function AimlabSidebarIcon(props?: { readonly size?: number }) {
  return h(AimlabLogoIcon, { size: props?.size ?? 16 })
}

export function AimlabMainPage({ ctx }: { readonly ctx: ClientContext }) {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  const [tab, setTab] = React.useState<AimlabCenterTab>(() => requestedCenterTab ?? 'settings')
  const [notice, setNotice] = React.useState<string | null>(null)

  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot())), [])
  React.useEffect(() => {
    if (requestedCenterTab) {
      setTab(requestedCenterTab)
      requestedCenterTab = null
    }
    const onRequest = () => {
      if (requestedCenterTab) {
        setTab(requestedCenterTab)
        requestedCenterTab = null
      }
    }
    centerTabListeners.add(onRequest)
    return () => { centerTabListeners.delete(onRequest) }
  }, [])

  const settings = snap.settings
  const isFullWorkspace = tab === 'jobs' || tab === 'connections'

  const updateSetting = async (patch: Record<string, unknown>) => {
    await clientApi.updateSettings(patch)
    setNotice('全局设置已保存')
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
          h('div', { className: 'aml-muted' }, '科学计算流程编排 · 作业调度监视 · 多 SSH 复用'),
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
            { className: 'aml-center-grid' },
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
                  '自动状态轮询基准 (秒)',
                  h('input', {
                    className: 'aml-input',
                    type: 'number',
                    min: 5,
                    value: String(settings.pollIntervalSec),
                    onChange: (e: { target: HTMLInputElement }) => void updateSetting({ pollIntervalSec: Math.max(5, Number(e.target.value) || 15) }),
                  }),
                  h('span', { className: 'aml-muted' }, '按资源合并查询。运行中至少间隔 15 秒，排队中至少 30 秒，连接失败时会延长间隔。'),
                ),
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
                '集群的作业系统（Slurm / LSF）、可用分区/队列以及软件工具环境会在 SSH 首次登录后自动探测，并由 Agent 与你确认后沉淀为可复用的集群/工具 Skill。',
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
              h('div', { className: 'aml-hint-box' }, '调整字体大小会实时作用于「流程」「作业」「连接」终端、日志以及插件控制中心面板。'),
            ),
            h(
              'section',
              { className: 'aml-card' },
              h('div', { className: 'aml-card-head' }, h('strong', null, '运行概览')),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '已登记计算资源'), h('strong', { className: 'aml-stat-val' }, String(snap.resources.length))),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '当前会话计算流程'), h('strong', { className: 'aml-stat-val' }, String(snap.workflows.length))),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '全局作业记录'), h('strong', { className: 'aml-stat-val' }, String(snap.jobs.length))),
              h('div', { className: 'aml-stat-row' }, h('span', { className: 'aml-stat-label' }, '可用科学手册与集群/工具 Skill'), h('strong', { className: 'aml-stat-val' }, String(snap.skills.length))),
              h('div', { className: 'aml-hint-box' }, '提示：在任意会话顶部可切换「流程」「作业」「连接」页签；也可使用斜杠命令 /aimlab。'),
            ),
          )
        : h(
            'section',
            { className: 'aml-card' },
            h('div', { className: 'aml-card-head' }, h('strong', null, '正在加载插件配置…')),
            h('div', { className: 'aml-muted' }, '正在向 DSH 宿主读取计算资源与全局设置。'),
          )
      : h(
          'div',
          { className: 'aml-center-grid' },
          snap.skills.map((sk) =>
            h(
              'section',
              { key: sk.name, className: 'aml-card' },
              h(
                'div',
                { className: 'aml-card-head' },
                h('strong', null, sk.name),
                h('span', { className: 'aml-tag' }, sk.source === 'user' ? (sk.kind === 'cluster' ? '集群 Skill' : '工具 Skill') : '第一方内置 Skill'),
              ),
              h('p', { className: 'aml-muted' }, sk.description),
            ),
          ),
          snap.customTools.map((tool) =>
            h(
              'section',
              { key: tool.id, className: 'aml-card' },
              h('div', { className: 'aml-card-head' }, h('strong', null, tool.name), h('span', { className: 'aml-tag' }, tool.category)),
              h('p', { className: 'aml-muted' }, tool.description),
            ),
          ),
        ),
  )
}

export function AimlabComposerPill({ ctx }: { readonly ctx?: ClientContext }) {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot())), [])
  const unreadCount = snap.jobs.filter((j) => j.needsAttention).length

  return h(
    'button',
    {
      type: 'button',
      className: 'aml-composer-pill',
      title: '打开 AIMatterLab 控制中心（配置 SSH 连接、查看全局作业与科学手册）',
      onClick: () => openAimlabCenter(ctx, unreadCount > 0 ? 'jobs' : 'connections'),
    },
    h(AimlabLogoIcon, { size: 14 }),
    h('span', null, 'AIMatterLab'),
    unreadCount > 0 ? h('span', { className: 'aml-badge' }, String(unreadCount)) : h('span', { className: 'aml-muted' }, '连接/作业'),
  )
}

export function AimlabBundleConfig() {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot())), [])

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
