import xtermCss from '@xterm/xterm/css'
import { dismissAlert } from './api.ts'
import { installBrand } from './brand.ts'
import { AimlabComposerPill } from './composer-pill.ts'
import { ConnectionsView } from './connections-view.ts'
import { FlowView } from './flow-view.ts'
import { JobsView, partialFailureSummary } from './jobs-view.ts'
import { h, React, useClientStore, type ClientContext } from './runtime.ts'
import { AimlabLogoIcon, AimlabMainPage, AimlabSettingsSection, AimlabWorkflowIcon } from './settings-view.ts'
import { SCIENCE_SETTINGS_CSS } from './settings-styles.ts'
import { AIMLAB_CSS } from './styles.ts'
import { installUpdateViews, UPDATE_CSS } from './update-view.ts'

export const name = 'aimatterlab-client'
export const inject = ['slots'] as const

const STYLE_ID = 'aimatterlab/client.css'

function injectStylesheet(): () => void {
  if (typeof document === 'undefined') return () => {}
  const fullCss = `${AIMLAB_CSS}\n${SCIENCE_SETTINGS_CSS}\n${UPDATE_CSS}\n${xtermCss}`
  const existing = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)
  if (existing) {
    existing.textContent = fullCss
    return () => { existing.remove() }
  }
  const style = document.createElement('style')
  style.setAttribute('data-plugin', 'aimatterlab')
  style.setAttribute('data-plugin-css', STYLE_ID)
  style.textContent = fullCss
  document.head.appendChild(style)
  return () => { style.remove() }
}

function AimlabAlertToasts({ sessionId }: { readonly sessionId: string }) {
  const snap = useClientStore(sessionId)
  if (snap.alerts.length === 0) return null
  return h(
    'div',
    { className: 'aml-toast-stack', role: 'status' },
    snap.alerts.map((a) =>
      h(
        'div',
        { key: a.id, className: `aml-toast ${a.status === 'completed' ? 'is-ok' : a.status === 'partial_failed' ? 'is-partial' : 'is-err'}` },
        h(
          'span',
          null,
          a.status === 'partial_failed'
            ? `${a.title} · ${partialFailureSummary(snap.jobs.find((j) => j.id === a.jobId && j.status === a.status)?.nodes)}`
            : a.status === 'completed' ? `作业已完成：${a.title}` : `作业异常 (${a.status})：${a.title}`,
        ),
        h('button', { type: 'button', className: 'aml-btn-link', 'aria-label': '关闭通知', onClick: () => dismissAlert(a.id) }, '×'),
      ),
    ),
  )
}

function AimlabSessionView(props: {
  readonly viewKey: 'flow' | 'jobs' | 'connections'
  readonly ctx: ClientContext
  readonly sessionId: string
}) {
  const child =
    props.viewKey === 'flow'
      ? h(FlowView, { ctx: props.ctx, sessionId: props.sessionId })
      : props.viewKey === 'jobs'
        ? h(JobsView, { ctx: props.ctx, sessionId: props.sessionId })
        : h(ConnectionsView, { ctx: props.ctx, sessionId: props.sessionId })

  return h('div', { 'data-aml-session-view': props.viewKey }, child, h(AimlabAlertToasts, { sessionId: props.sessionId }))
}

function AimlabComposerDisclosure({ session }: { readonly session?: { readonly running?: unknown } }) {
  const [state, setState] = React.useState<'collapsed' | 'hover' | 'pinned'>('collapsed')
  const expanded = state !== 'collapsed'
  const [btn, setBtn] = React.useState<HTMLButtonElement | null>(null)

  React.useEffect(() => {
    if (!btn) return
    const seat = btn.closest('[data-composer-seat]')
    if (!seat) return

    const editing = () => seat.querySelector(
      '[data-composer-card] [aria-expanded="true"], [data-goal-bar] [aria-expanded="true"], ' +
      'textarea:focus, input:focus, [contenteditable="true"]:focus',
    )
    let timer: number | undefined
    const collapse = () => {
      if (timer !== undefined) return
      timer = window.setTimeout(() => {
        timer = undefined
        if (!seat.matches(':hover') && !editing()) setState((prev) => prev === 'hover' ? 'collapsed' : prev)
      }, 130)
    }
    const enter = (ev: Event) => {
      if ((ev as PointerEvent).pointerType !== 'mouse' || !seat.parentElement?.querySelector('[data-aml-session-view]')) return
      window.clearTimeout(timer)
      timer = undefined
      setState((prev) => prev === 'collapsed' ? 'hover' : prev)
    }
    const leave = (ev: Event) => {
      if ((ev as PointerEvent).pointerType === 'mouse') collapse()
    }
    const blur = (ev: Event) => {
      const next = (ev as FocusEvent).relatedTarget
      if (!(next instanceof Node) || !seat.contains(next)) collapse()
    }

    seat.addEventListener('pointerenter', enter)
    seat.addEventListener('pointerleave', leave)
    seat.addEventListener('focusout', blur)
    return () => {
      window.clearTimeout(timer)
      seat.removeEventListener('pointerenter', enter)
      seat.removeEventListener('pointerleave', leave)
      seat.removeEventListener('focusout', blur)
    }
  }, [btn])

  return h(
    'button',
    {
      type: 'button',
      ref: setBtn,
      className: 'aml-composer-disclosure',
      'data-aml-composer-disclosure': expanded ? 'expanded' : 'collapsed',
      'aria-expanded': expanded,
      'aria-label': expanded ? '收起对话栏' : session?.running ? '展开对话栏 · 运行中' : '展开对话栏',
      'data-pinned': state === 'pinned' ? '' : undefined,
      onClick: () => setState(expanded ? 'collapsed' : 'pinned'),
    },
    h('span', { className: 'aml-composer-chevron', 'aria-hidden': true }),
  )
}

export function apply(ctx: ClientContext): void {
  const disposers: Array<() => void> = [injectStylesheet(), installBrand(ctx), installUpdateViews(ctx)]

  // 1. Workspace and integrated settings
  disposers.push(
    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: 'aimatterlab',
          order: 25,
          label: () => '科学工作台',
        },
        AimlabWorkflowIcon,
      ),
    ),
    ctx.slots.inject('main', () =>
      ctx.slots.register(
        { name: 'main', key: 'aimatterlab', inject: () => ({ ctx }) },
        AimlabMainPage,
      ),
    ),
    ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        { name: 'settings.section', id: 'aimatterlab', order: 15, label: () => '科学计算' },
        AimlabSettingsSection,
      ),
    ),
    ctx.slots.inject('settings.section.icon', () =>
      ctx.slots.register({ name: 'settings.section.icon', id: 'aimatterlab' }, AimlabLogoIcon),
    ),
  )

  // 2. Composer quick pill (left) + bottom hover-expand composer bar disclosure (dock)
  disposers.push(
    ctx.slots.inject('conversation.input.left', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.left',
          id: 'aimlab-quick-pill',
          order: 110,
        },
        AimlabComposerPill,
      ),
    ),
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register({ name: 'conversation.input.dock', id: 'aimlab-composer-disclosure', order: 110 }, AimlabComposerDisclosure),
    ),
  )

  // 3. Session view tabs: 「流程」「作业」「连接」
  const tabs = [
    { viewKey: 'flow', label: '流程', order: 35 },
    { viewKey: 'jobs', label: '作业', order: 40 },
    { viewKey: 'connections', label: '连接', order: 45 },
  ] as const
  for (const { viewKey, label, order } of tabs) {
    disposers.push(ctx.slots.inject('conversation.view', () =>
      ctx.slots.register({
        name: 'conversation.view',
        id: `aimlab-${viewKey}`,
        order,
        label: () => label,
        inject: (sessionId: string) => ({ viewKey, ctx, sessionId }),
      }, AimlabSessionView),
    ))
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      while (disposers.length > 0) {
        try { disposers.pop()?.() } catch {}
      }
    }, 'aimatterlab-client: dispose')
  }
}
