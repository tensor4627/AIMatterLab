import { h, type ClientContext } from './runtime.ts'
import { AimlabLogoIcon } from './settings-view.ts'
import { BRAND_CSS } from './brand-styles.ts'

// A projection of adjoining carbon rings, drawn as a single continuous lattice.
function Lattice() {
  const atoms = [
    [18, 65], [51, 45], [84, 65], [84, 103], [51, 122], [18, 103],
    [117, 45], [150, 65], [150, 103], [117, 122],
    [51, 8], [117, 8], [84, -11],
  ]
  return h('svg', {
    className: 'aml-lattice', viewBox: '-20 -20 230 170', 'aria-hidden': true, fill: 'none',
  },
    h('g', { stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round' },
      h('path', { d: 'M18 65 51 45 84 65 84 103 51 122 18 103Z M84 65 117 45 150 65 150 103 117 122 84 103' }),
      h('path', { d: 'M51 45 51 8 84 -11 117 8 117 45' }),
      h('path', {
        d: 'M18 65 -15 45 M51 122 51 145 M117 122 117 145 M150 103 183 122 M150 65 183 45 M117 8 150 -11',
        strokeDasharray: '3 4', opacity: .52,
      }),
    ),
    atoms.map(([cx, cy], index) => h('circle', {
      key: index, cx, cy, r: index === 6 ? 8 : 4.8,
      fill: index === 6 ? '#F2B54E' : 'currentColor',
      stroke: 'var(--aml-bg)', strokeWidth: 2,
    })),
    h('circle', { cx: 117, cy: 45, r: 14, stroke: '#F2B54E', strokeWidth: 1.4 }),
  )
}

function copy(zh: string, en: string) {
  return [
    h('span', { key: 'zh', className: 'aml-brand-zh' }, zh),
    h('span', { key: 'en', className: 'aml-brand-en' }, en),
  ]
}

function shortcut(section: 'models' | 'aimatterlab', zh: string, en: string) {
  return h('button', {
    type: 'button', className: 'aml-home-link',
    onClick: () => window.dispatchEvent(new CustomEvent('aimatterlab:settings', { detail: section })),
  }, ...copy(zh, en),
  h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true },
    h('path', { fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', d: 'M4 12 12 4 M5 4 H12 V11' }),
  ))
}

function Wordmark() {
  return h('span', { className: 'aml-wordmark' }, 'AI', h('span', null, 'Matter'), 'Lab')
}

function Home() {
  return h('header', { className: 'aml-home' },
    h('div', { className: 'aml-home-intro' },
      h('div', { className: 'aml-home-brand' }, h(AimlabLogoIcon, { size: 32 }), h(Wordmark)),
      h('h1', null, ...copy('今天想研究什么？', 'What would you like to study?')),
      h('p', null, ...copy(
        '选择工作区，描述目标和已有数据，让助手规划计算流程。',
        'Choose a workspace and describe your goal and data to plan a workflow.',
      )),
      h('div', { className: 'aml-home-actions' },
        shortcut('models', '模型设置', 'Model settings'),
        shortcut('aimatterlab', '科学计算设置', 'Scientific computing'),
      ),
    ),
    h(Lattice),
  )
}

export function installBrand(ctx: ClientContext): () => void {
  const disposers: Array<() => void> = []
  if (typeof document !== 'undefined') {
    const style = document.createElement('style')
    style.dataset.pluginCss = 'aimatterlab/brand.css'
    style.textContent = BRAND_CSS
    document.head.appendChild(style)
    disposers.push(() => style.remove())
  }
  for (const [name, component] of [
    ['sidebar.brand.mark', AimlabLogoIcon],
    ['sidebar.brand.name', Wordmark],
    ['conversation.hero.brand.mark', Home],
  ] as const) {
    disposers.push(ctx.slots.inject(name, () => ctx.slots.register({ name }, component)))
  }
  return () => {
    while (disposers.length) disposers.pop()?.()
  }
}
