import xtermCss from '@xterm/xterm/css'
import { ConnectionsView } from './connections-view.ts'
import { FlowView } from './flow-view.ts'
import { JobsView } from './jobs-view.ts'
import { h, React, type ClientContext } from './runtime.ts'
import { AimlabBundleConfig, AimlabMainPage, AimlabSidebarIcon } from './settings-view.ts'
import { AIMLAB_CSS } from './styles.ts'

export const name = 'aimatterlab-client'
export const inject = ['slots'] as const

const STYLE_ID = 'aimatterlab/client.css'

function injectStylesheet(): () => void {
  if (typeof document === 'undefined') return () => {}
  const fullCss = `${AIMLAB_CSS}\n${xtermCss}`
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

  return h('div', { 'data-aml-session-view': props.viewKey }, child)
}

function AimlabComposerDisclosure({ session }: { readonly session?: { readonly running?: unknown } }) {
  const [expanded, setExpanded] = React.useState(false)
  const [btn, setBtn] = React.useState<HTMLButtonElement | null>(null)
  const pinned = React.useRef(false)

  React.useEffect(() => {
    if (!btn) return
    const seat = btn.closest('[data-composer-seat]')
    if (!seat) return

    const pickerOpen = () => Boolean(seat.querySelector('[data-composer-card] [aria-expanded="true"]'))
    let timer: number | undefined
    const collapse = () => {
      if (timer !== undefined || pinned.current) return
      timer = window.setTimeout(() => {
        timer = undefined
        if (!seat.matches(':hover') && !pickerOpen()) setExpanded(false)
      }, 130)
    }
    const enter = (ev: Event) => {
      if ((ev as PointerEvent).pointerType !== 'mouse' || !seat.parentElement?.querySelector('[data-aml-session-view]')) return
      window.clearTimeout(timer)
      timer = undefined
      pinned.current = false
      setExpanded(true)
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
      onClick: () => {
        pinned.current = !expanded
        setExpanded(!expanded)
      },
    },
    h('span', { className: 'aml-composer-chevron', 'aria-hidden': true }),
  )
}

export function apply(ctx: ClientContext): void {
  const disposers: Array<() => void> = [injectStylesheet()]

  // 1. Sidebar entry + main settings page (like CodeRuler)
  disposers.push(
    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: 'aimatterlab',
          order: 25,
          label: () => 'AIMatterLab',
          inject: () => ({ ctx }),
        },
        AimlabSidebarIcon,
      ),
    ),
    ctx.slots.inject('main', () =>
      ctx.slots.register(
        { name: 'main', key: 'aimatterlab', inject: () => ({ ctx }) },
        AimlabMainPage,
      ),
    ),
    ctx.slots.inject('plugins.bundle.config', () =>
      ctx.slots.register({ name: 'plugins.bundle.config', key: 'aimatterlab' }, AimlabBundleConfig),
    ),
  )

  // 2. Bottom hover-expand composer bar disclosure
  disposers.push(
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register({ name: 'conversation.input.dock', id: 'aimlab-composer-disclosure', order: 110 }, AimlabComposerDisclosure),
    ),
  )

  // 3. Session view tabs: 「流程」「作业」「连接」
  disposers.push(
    ctx.slots.inject('conversation.view', () =>
      ctx.slots.register(
        {
          name: 'conversation.view',
          id: 'aimlab-flow',
          order: 30,
          label: () => '流程',
          inject: (sessionId: string) => ({ viewKey: 'flow', ctx, sessionId }),
        },
        AimlabSessionView,
      ),
    ),
    ctx.slots.inject('conversation.view', () =>
      ctx.slots.register(
        {
          name: 'conversation.view',
          id: 'aimlab-jobs',
          order: 40,
          label: () => '作业',
          inject: (sessionId: string) => ({ viewKey: 'jobs', ctx, sessionId }),
        },
        AimlabSessionView,
      ),
    ),
    ctx.slots.inject('conversation.view', () =>
      ctx.slots.register(
        {
          name: 'conversation.view',
          id: 'aimlab-connections',
          order: 50,
          label: () => '连接',
          inject: (sessionId: string) => ({ viewKey: 'connections', ctx, sessionId }),
        },
        AimlabSessionView,
      ),
    ),
  )

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      while (disposers.length > 0) {
        try { disposers.pop()?.() } catch {}
      }
    }, 'aimatterlab-client: dispose')
  }
}
