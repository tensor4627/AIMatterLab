import {
  requestComposerActivity, requestComposerMode, subscribeComposerEvents,
  type ComposerActivity, type ComposerEvent,
} from './api.ts'
import { COMPOSER_PILL_STATE_LABELS, selectComposerPillState } from './composer-pill-state.ts'
import { h, React } from './runtime.ts'

const emptyActivity: ComposerActivity = { workflows: [], jobs: [], eventSequence: -1 }

type WorkflowEvent = Extract<ComposerEvent, { type: 'workflow.updated' | 'job.updated' | 'job.deleted' }>

function updateActivity(activity: ComposerActivity, event: WorkflowEvent): ComposerActivity {
  if (event.eventSequence !== undefined && event.eventSequence <= activity.eventSequence) return activity
  const eventSequence = event.eventSequence ?? activity.eventSequence
  if (event.type === 'workflow.updated') {
    const workflows = activity.workflows.filter((workflow) => workflow.id !== event.workflow.id)
    return { ...activity, eventSequence, workflows: [...workflows, event.workflow] }
  }
  const jobId = event.type === 'job.updated' ? event.job.id : event.jobId
  const jobs = activity.jobs.filter((job) => job.id !== jobId)
  if (event.type === 'job.updated') return { ...activity, eventSequence, jobs: [...jobs, event.job] }
  return jobs.length === activity.jobs.length ? activity : { ...activity, eventSequence, jobs }
}

function useMode(sessionId: string) {
  const [enabled, setEnabled] = React.useState<boolean | null>(null)
  const [busy, setBusy] = React.useState(true)
  const [failed, setFailed] = React.useState(false)
  const toggle = React.useRef<(() => void) | null>(null)

  React.useEffect(() => {
    let mode: boolean | null = null
    let pending: { controller: AbortController; isWrite: boolean; receivedEvent: boolean } | undefined

    const operate = (desired?: boolean) => {
      if (pending) return
      const request = { controller: new AbortController(), isWrite: desired !== undefined, receivedEvent: false }
      pending = request
      setBusy(true)
      setFailed(false)
      const result = requestComposerMode(sessionId, request.controller.signal, desired)
        .then((value) => ({ value, confirmed: true }))
        .catch(async (error: unknown) => {
          if (!request.isWrite || pending !== request || request.receivedEvent) throw error
          // The host may have committed before the write response was interrupted.
          const value = await requestComposerMode(sessionId, request.controller.signal)
          return { value, confirmed: value === desired }
        })
      void result.then(({ value, confirmed }) => {
        if (pending !== request || request.receivedEvent) return
        mode = value
        setEnabled(value)
        setFailed(!confirmed)
      }, () => {
        if (pending !== request || request.receivedEvent) return
        mode = null
        setEnabled(null)
        setFailed(true)
      }).finally(() => {
        if (pending !== request) return
        pending = undefined
        setBusy(false)
      })
    }

    const unsubscribe = subscribeComposerEvents((event) => {
      if (event.type === 'ready') {
        if (pending && !pending.isWrite) {
          pending.controller.abort()
          pending = undefined
        }
        operate()
      } else if (event.type === 'mode.updated' && event.sessionId === sessionId) {
        mode = event.enabled
        setEnabled(mode)
        setFailed(false)
        if (pending?.isWrite) pending.receivedEvent = true
        else if (pending) {
          pending.controller.abort()
          pending = undefined
          setBusy(false)
        }
      }
    })
    toggle.current = () => operate(mode === null ? undefined : !mode)
    operate()
    return () => {
      unsubscribe()
      pending?.controller.abort()
      pending = undefined
      toggle.current = null
    }
  }, [sessionId])

  return { enabled, busy, failed, toggle }
}

function useActivity(sessionId: string, enabled: boolean): ComposerActivity {
  const [activity, setActivity] = React.useState(emptyActivity)

  React.useEffect(() => {
    if (!enabled) {
      setActivity(emptyActivity)
      return
    }

    let pending: { controller: AbortController; events: WorkflowEvent[] } | undefined
    let current = emptyActivity

    const refresh = () => {
      pending?.controller.abort()
      const request = { controller: new AbortController(), events: [] as WorkflowEvent[] }
      pending = request
      void requestComposerActivity(sessionId, request.controller.signal).then((snapshot) => {
        if (pending !== request) return
        current = request.events.reduce(updateActivity, snapshot)
        setActivity(current)
      }).catch(() => {}).finally(() => {
        if (pending === request) pending = undefined
      })
    }

    const unsubscribe = subscribeComposerEvents((event) => {
      if (event.type === 'ready') {
        refresh()
        return
      }
      if (event.type === 'mode.updated') return
      if (event.type === 'workflow.updated' && event.workflow.sessionId !== sessionId) return
      if (event.type === 'job.updated' && (event.job.sessionId !== sessionId || event.job.kind !== 'workflow')) return

      pending?.events.push(event)
      const next = updateActivity(current, event)
      if (next !== current) {
        current = next
        setActivity(current)
      }
    })
    refresh()
    return () => {
      unsubscribe()
      pending?.controller.abort()
      pending = undefined
    }
  }, [sessionId, enabled])

  return activity
}

function SessionComposerPill({ sessionId }: { readonly sessionId: string }) {
  const { enabled, busy, failed, toggle } = useMode(sessionId)
  const activity = useActivity(sessionId, enabled === true)
  const state = busy || enabled === null ? 'unknown'
    : selectComposerPillState(enabled, sessionId, activity.workflows, activity.jobs)
  const description = failed ? (enabled === null ? '读取模式失败，点击重试' : '切换模式失败，点击重试')
    : state === 'unknown' ? '正在同步模式' : COMPOSER_PILL_STATE_LABELS[state]

  return h('button', {
    type: 'button', className: 'aml-mode-pill', 'data-state': state,
    'aria-pressed': state === 'unknown' ? 'mixed' : enabled, 'aria-busy': busy, disabled: busy,
    'aria-label': `AIMatterLab · ${description}`, title: description,
    onClick: () => toggle.current?.(),
  }, 'AIMatterLab')
}

export function AimlabComposerPill({ sessionId }: { readonly sessionId?: string }) {
  return sessionId ? h(SessionComposerPill, { key: sessionId, sessionId }) : null
}
