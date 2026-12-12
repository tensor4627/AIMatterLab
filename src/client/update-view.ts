import { h, React, type ClientContext } from './runtime.ts'
import { updatePresentation, watchUpdates, type UpdateBridge } from './update-state.ts'

declare global {
  interface Window { readonly aimatterlabUpdates?: UpdateBridge }
}

export function installUpdateViews(ctx: ClientContext): () => void {
  const bridge = typeof window !== 'undefined' && window.aimatterlabUpdates
  if (!bridge) return () => {}
  const updates = watchUpdates(bridge)
  function useUpdates() {
    const [view, setView] = React.useState(updates.snapshot)
    React.useEffect(() => updates.listen(setView), [])
    return { ...updatePresentation(view), phase: view.phase, pending: view.pending }
  }

  function UpdateRow() {
    const { phase, current, target, summary, detail, progress, action, label, pending } = useUpdates()
    const checking = pending === 'check' || phase === 'checking'
    return h('section', {
      className: 'aml-update-row', 'aria-label': '应用更新', 'data-aml-updates': '', 'data-aml-update-phase': phase,
    },
      h('div', { className: 'aml-update-line' },
        h('div', { className: 'aml-update-info' },
          h('div', { className: 'aml-update-title' },
            '应用更新',
            h('span', { className: 'aml-update-version' }, current ? 'AIMatterLab ' + current : pending === 'getState' ? 'AIMatterLab' : 'AIMatterLab · 版本未知'),
          ),
          h('div', { role: 'status', 'aria-live': 'polite', 'aria-atomic': true },
            summary && h('div', { className: 'aml-update-status' }, summary),
            detail && h('div', { className: 'aml-update-detail' }, detail),
          ),
        ),
        action || checking ? h('button', {
          type: 'button', 'data-aml-update-action': action || 'check', disabled: !action,
          onClick: () => { if (action) void updates.run(action, target) },
        }, checking ? '检查中…' : label) : null,
      ),
      progress && h('div', { className: 'aml-update-progress' },
        h('progress', { max: 100, value: progress.value, 'aria-label': '更新下载进度' }),
        progress.size && h('span', null, progress.size),
        progress.value !== undefined && h('strong', null, progress.value + '%'),
      ),
    )
  }

  function UpdateIndicator({ wide }: { readonly wide?: boolean }) {
    const { phase, summary, progress } = useUpdates()
    if (!['available', 'downloading', 'downloaded', 'installing'].includes(phase)) return null
    const label = summary + (progress?.value === undefined ? '' : ' ' + progress.value + '%')
    return h('button', {
      type: 'button', className: 'aml-update-indicator', 'data-aml-update-indicator': phase, 'data-wide': !!wide,
      title: label, 'aria-label': '应用更新 · ' + label,
      onClick: () => window.dispatchEvent(new CustomEvent('aimatterlab:settings', { detail: 'general' })),
    },
      h('svg', {
        viewBox: '0 0 20 20', width: 17, height: 17, 'aria-hidden': true,
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none',
      }, h('path', { d: phase === 'downloaded' ? 'M4 10l4 4L16 5' : 'M10 2v10m-4-4 4 4 4-4M3 13v3h14v-3' })),
      wide ? h('span', null, label) : null,
    )
  }

  const section = ctx.slots.inject('settings.general.item', () => ctx.slots.register(
    { name: 'settings.general.item', id: 'aimatterlab-updates', order: 5 }, UpdateRow,
  ))
  const footer = ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
    { name: 'sidebar.footer.action', id: 'aimatterlab-update-status', order: 5 }, UpdateIndicator,
  ))
  return () => { footer(); section(); updates.dispose() }
}

export const UPDATE_CSS = `
.aml-update-row {
  container-type: inline-size;
  border-bottom: .5px solid var(--dsw-alias-border-l2, var(--aml-border));
  padding: 14px 0 16px;
  font: 14px/1.5 var(--aml-font-sans);
  font-variant-numeric: tabular-nums;
  color: var(--aml-text);
}
.aml-update-line, .aml-update-title, .aml-update-progress {
  display: flex; align-items: center; gap: 4px 12px;
}
.aml-update-info { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.aml-update-title { flex-wrap: wrap; }
.aml-update-version, .aml-update-detail, .aml-update-progress {
  color: var(--aml-muted); font-size: 12px;
}
.aml-update-status, .aml-update-detail { margin-top: 4px; }
.aml-update-status { color: var(--aml-accent); font-size: 13px; }
.aml-update-row[data-aml-update-phase="error"] .aml-update-status { color: var(--aml-err); }
.aml-update-progress { margin-top: 10px; flex-wrap: wrap; }
.aml-update-progress progress {
  flex: 1; min-width: 5em; width: 0; height: 7px; border: 0; accent-color: var(--aml-accent);
}
.aml-update-progress strong { color: var(--aml-text); }
.aml-update-row button, .aml-update-indicator {
  border: 0; font: 500 13px/1.4 var(--aml-font-sans); cursor: pointer;
  padding: 7px 12px; min-height: 34px; border-radius: var(--dsw-radius-md, 8px);
  background: var(--aml-tint); color: var(--aml-accent);
}
.aml-update-row button { flex: none; }
.aml-update-row button:is([data-aml-update-action="download"], [data-aml-update-action="install"]) {
  background: var(--aml-accent); color: var(--aml-accent-fg);
}
.aml-update-row button:disabled { cursor: wait; }
.aml-update-row button:enabled:hover, .aml-update-indicator:hover { filter: brightness(.93); }
.aml-update-row button:focus-visible, .aml-update-indicator:focus-visible {
  outline: 2px solid var(--aml-accent); outline-offset: 2px;
}
.aml-update-indicator {
  display: flex; gap: 7px; align-items: center; min-width: 0; margin-bottom: 4px;
}
.aml-update-indicator svg { flex: none; }
.aml-update-indicator span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.aml-update-indicator[data-wide="false"] { justify-content: center; width: 34px; padding: 0; }
@container (max-width: 330px) {
  .aml-update-line { flex-direction: column; align-items: flex-start; gap: 8px; }
}
`
