import { clientApi, getStoreSnapshot, subscribeStore } from './api.ts'
import { h, React, type ClientContext } from './runtime.ts'

export function AimlabSidebarIcon({ ctx }: { readonly ctx?: ClientContext }) {
  return h(
    'button',
    {
      type: 'button',
      className: 'aml-sidebar-btn',
      title: 'AIMatterLab 科学计算插件设置',
      onClick: () => ctx?.layout?.selectPanel?.('aimatterlab'),
    },
    h(
      'svg',
      { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
      h('circle', { cx: 12, cy: 12, r: 3 }),
      h('ellipse', { cx: 12, cy: 12, rx: 10, ry: 4.5, transform: 'rotate(30 12 12)' }),
      h('ellipse', { cx: 12, cy: 12, rx: 10, ry: 4.5, transform: 'rotate(-30 12 12)' }),
    ),
    h('span', null, 'AIMatterLab'),
  )
}

export function AimlabMainPage({ ctx }: { readonly ctx: ClientContext }) {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  const [tab, setTab] = React.useState<'settings' | 'tools'>('settings')
  const [notice, setNotice] = React.useState<string | null>(null)

  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot())), [])

  const settings = snap.settings

  const updateSetting = async (patch: Record<string, unknown>) => {
    await clientApi.updateSettings(patch)
    setNotice('全局设置已保存')
  }

  return h(
    'div',
    { className: 'aml-center-page' },
    h(
      'header',
      { className: 'aml-center-head' },
      h('div', null, h('h1', { className: 'aml-h1' }, 'AIMatterLab 控制中心'), h('div', { className: 'aml-muted' }, '科学计算流程编排 · 作业调度监视 · 多 SSH 复用')),
      h(
        'div',
        { className: 'aml-seg' },
        h('button', { type: 'button', className: tab === 'settings' ? 'is-active' : '', onClick: () => setTab('settings') }, '全局设置与状态'),
        h('button', { type: 'button', className: tab === 'tools' ? 'is-active' : '', onClick: () => setTab('tools') }, '科学手册与工具模板'),
      ),
    ),
    notice ? h('div', { className: 'aml-notice' }, notice, h('button', { type: 'button', className: 'aml-btn-link', onClick: () => setNotice(null) }, '×')) : null,
    tab === 'settings' && settings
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
                '状态轮询间隔 (秒)',
                h('input', {
                  className: 'aml-input',
                  type: 'number',
                  min: 5,
                  value: String(settings.pollIntervalSec),
                  onChange: (e: { target: HTMLInputElement }) => void updateSetting({ pollIntervalSec: Math.max(5, Number(e.target.value) || 15) }),
                }),
              ),
              h(
                'label',
                null,
                '默认 Slurm 分区',
                h('input', {
                  className: 'aml-input',
                  value: settings.defaultSlurmPartition,
                  onChange: (e: { target: HTMLInputElement }) => void updateSetting({ defaultSlurmPartition: e.target.value }),
                }),
              ),
              h(
                'label',
                null,
                '默认 LSF 队列',
                h('input', {
                  className: 'aml-input',
                  value: settings.defaultLsfQueue,
                  onChange: (e: { target: HTMLInputElement }) => void updateSetting({ defaultLsfQueue: e.target.value }),
                }),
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
          ),
          h(
            'section',
            { className: 'aml-card' },
            h('div', { className: 'aml-card-head' }, h('strong', null, '运行概览')),
            h('div', { className: 'aml-kv' }, `已登记计算资源: ${snap.resources.length}`),
            h('div', { className: 'aml-kv' }, `当前会话计算流程: ${snap.workflows.length}`),
            h('div', { className: 'aml-kv' }, `全局作业记录: ${snap.jobs.length}`),
            h('div', { className: 'aml-kv' }, `内置科学手册 Skill: ${snap.skills.length}`),
            h('div', { className: 'aml-muted' }, '提示：在任意会话顶部可切换「流程」「作业」「连接」页签；也可使用斜杠命令 /aimlab。'),
          ),
        )
      : h(
          'div',
          { className: 'aml-center-grid' },
          snap.skills.map((sk) =>
            h(
              'section',
              { key: sk.name, className: 'aml-card' },
              h('div', { className: 'aml-card-head' }, h('strong', null, sk.name), h('span', { className: 'aml-tag' }, '内置手册')),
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

export function AimlabBundleConfig() {
  const [snap, setSnap] = React.useState(getStoreSnapshot)
  React.useEffect(() => subscribeStore(() => setSnap(getStoreSnapshot())), [])

  return h(
    'div',
    { className: 'aml-bundle-cfg' },
    h('strong', null, 'AIMatterLab 科学计算插件'),
    h(
      'div',
      { className: 'aml-muted' },
      `计算资源 ${snap.resources.length} 个 · 作业 ${snap.jobs.length} 项 · 默认轮询 ${snap.settings?.pollIntervalSec ?? 15}s`,
    ),
  )
}
