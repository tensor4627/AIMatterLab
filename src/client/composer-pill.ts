import type { JobRecord, ResourceStatusSnapshot, WorkflowRecord } from '../shared/types.ts'
import { isActiveJobStatus } from '../shared/job-sort.ts'
import { clientApi, subscribeWorkflowActivity } from './api.ts'
import { selectPillWorkflowActivity, type PillWorkflowStatus } from './composer-pill-state.ts'
import { h, React } from './runtime.ts'

export const PILL_LOCALE = 'aimatterlab.composer'

const zh = {
  'mode.off': '当前会话已关闭，点击启用',
  'mode.on': '当前会话已启用，点击关闭',
  'mode.loading': '正在读取当前会话设置',
  'mode.retry': '无法读取当前会话设置，点击重新读取',
  'mode.saving': '正在保存当前会话设置',
  'mode.saveFailed': '未能确认保存',
  'activity.loading': '正在读取作业状态',
  'activity.disconnected': '作业状态更新已断开，待重新核对',
  'activity.remotePaused': '计算资源连接已断开，暂时保留最后一次作业状态；可在「连接」页签恢复',
  'activity.unavailable': '暂时无法更新作业状态',
  'status.none': '当前会话暂无计算流程',
  'status.ready': '当前会话有计算流程，尚未提交作业',
  'status.pending': '计算流程作业等待提交',
  'status.submitting': '计算流程作业正在提交',
  'status.queued': '计算流程作业排队中',
  'status.running': '计算流程作业运行中',
  'status.failed': '计算流程作业异常待处理',
  'status.unknown': '计算流程作业状态未知，待核对回执',
  'status.handled-failed': '计算流程作业异常已标记处理',
  'status.handled-unknown': '计算流程作业状态未知，已标记处理',
  'status.completed': '计算流程作业成功完成',
  'status.cancelled': '计算流程作业已取消',
} as const

type PillLocaleKey = keyof typeof zh
type Translate = (key: PillLocaleKey) => string

const REQUEST_TIMEOUT_MS = 10_000

function requestSignal(lifetime: AbortSignal): AbortSignal {
  return AbortSignal.any([lifetime, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
}

const en: Record<PillLocaleKey, string> = {
  'mode.off': 'Off for this conversation; click to enable',
  'mode.on': 'On for this conversation; click to turn off',
  'mode.loading': 'Reading this conversation’s setting',
  'mode.retry': 'Could not read this conversation’s setting; click to try again',
  'mode.saving': 'Saving this conversation’s setting',
  'mode.saveFailed': 'Could not confirm that the setting was saved',
  'activity.loading': 'Reading job status',
  'activity.disconnected': 'Job status updates disconnected; awaiting verification',
  'activity.remotePaused': 'Compute connection lost; status is from the last observation. Reconnect in Connections',
  'activity.unavailable': 'Could not refresh job status',
  'status.none': 'No workflow for this conversation',
  'status.ready': 'Workflow available; no job submitted',
  'status.pending': 'Workflow job awaiting submission',
  'status.submitting': 'Submitting workflow job',
  'status.queued': 'Workflow job queued',
  'status.running': 'Workflow job running',
  'status.failed': 'Workflow job failed and needs attention',
  'status.unknown': 'Workflow job status unknown; check submission records',
  'status.handled-failed': 'Workflow job failure acknowledged',
  'status.handled-unknown': 'Unknown workflow job status acknowledged',
  'status.completed': 'Workflow job completed successfully',
  'status.cancelled': 'Workflow job cancelled',
}

export const pillDictionaries = { zh, en }

interface PillProps {
  readonly sessionId?: string
  readonly t?: Translate
}

interface Activity {
  readonly workflows: readonly WorkflowRecord[]
  readonly jobs: readonly JobRecord[]
  readonly sshStatuses: ReadonlyMap<string, ResourceStatusSnapshot['state']>
}

type ActivityAvailability = 'loading' | 'available' | 'unavailable' | 'disconnected' | 'remotePaused'

function useSessionActivity(sessionId: string, enabled: boolean): {
  readonly status: PillWorkflowStatus
  readonly availability: ActivityAvailability
} {
  const [status, setStatus] = React.useState<PillWorkflowStatus>('none')
  const [availability, setAvailability] = React.useState<ActivityAvailability>('loading')
  const [remotePaused, setRemotePaused] = React.useState(false)

  React.useEffect(() => {
    if (!enabled) {
      setAvailability('loading')
      setStatus('none')
      setRemotePaused(false)
      return
    }
    const lifetime = new AbortController()
    let activity: Activity = { workflows: [], jobs: [], sshStatuses: new Map() }
    const publish = () => {
      const { status, job } = selectPillWorkflowActivity(sessionId, activity.workflows, activity.jobs)
      setStatus(status)
      setRemotePaused(Boolean(job && job.nodes.some((node) => {
        const resourceState = activity.sshStatuses.get(node.resourceId)
        return isActiveJobStatus(node.status) && resourceState !== undefined && resourceState !== 'connected'
      }) && (status === 'running' || status === 'queued' || status === 'pending' || status === 'submitting')))
    }
    let changes: Array<(snapshot: Activity) => Activity> | null = null
    let disconnected = false
    const applyChange = (change: (snapshot: Activity) => Activity) => {
      changes?.push(change)
      activity = change(activity)
      publish()
    }
    const load = async () => {
      const newer: NonNullable<typeof changes> = []
      changes = newer
      try {
        const snapshot: Activity = await clientApi.getSessionWorkflowActivity(sessionId, requestSignal(lifetime.signal))
        if (lifetime.signal.aborted || changes !== newer) return
        activity = newer.reduce((current, change) => change(current), snapshot)
        publish()
        setAvailability(disconnected ? 'disconnected' : 'available')
      } catch {
        if (lifetime.signal.aborted || changes !== newer) return
        setAvailability(disconnected ? 'disconnected' : 'unavailable')
      } finally {
        if (changes === newer) changes = null
      }
    }

    setAvailability('loading')
    setStatus('none')
    const unsubscribe = subscribeWorkflowActivity((event) => {
      if (event.type === 'ready') {
        // The stream has no replay. Refresh on reconnect, not on a polling timer.
        disconnected = false
        void load()
      } else if (event.type === 'disconnected') {
        disconnected = true
        setAvailability('disconnected')
      } else if (event.type === 'workflow.updated') {
        const workflow = event.workflow
        if (workflow.sessionId !== sessionId) return
        applyChange((old) => ({ ...old, workflows: [...old.workflows.filter(({ id }) => id !== workflow.id), workflow] }))
      } else if (event.type === 'job.updated') {
        const job = event.job
        if (job.sessionId !== sessionId || job.kind !== 'workflow') return
        applyChange((old) => ({ ...old, jobs: [...old.jobs.filter(({ id }) => id !== job.id), job] }))
      } else if (event.type === 'job.deleted') {
        applyChange((old) => ({ ...old, jobs: old.jobs.filter(({ id }) => id !== event.jobId) }))
      } else if (event.type === 'ssh.status') {
        const { resourceId, state } = event.status
        applyChange((old) => ({ ...old, sshStatuses: new Map(old.sshStatuses).set(resourceId, state) }))
      }
    })
    void load()
    return () => {
      unsubscribe()
      lifetime.abort()
    }
  }, [sessionId, enabled])

  return { status, availability: availability === 'available' && remotePaused ? 'remotePaused' : availability }
}

// Key the inner instance so a reused Slot cannot show or update another session's state.
export function AimlabComposerPill({ sessionId, t }: PillProps) {
  return sessionId ? h(SessionComposerPill, { key: sessionId, sessionId, t }) : null
}

function SessionComposerPill({ sessionId, t = (key) => zh[key] }: PillProps & { readonly sessionId: string }) {
  const [enabled, setEnabled] = React.useState(false)
  const [phase, setPhase] = React.useState<'loading' | 'ready' | 'saving' | 'retry'>('loading')
  const [saveFailed, setSaveFailed] = React.useState(false)
  const lifetime = React.useRef<AbortController | null>(null)
  const requestInFlight = React.useRef(false)
  const detailsId = React.useId()
  const { status, availability } = useSessionActivity(sessionId, enabled)

  const load = async (signal: AbortSignal, expected?: boolean) => {
    requestInFlight.current = true
    setPhase('loading')
    try {
      const current = await clientApi.getSessionMode(sessionId, requestSignal(signal))
      if (signal.aborted) return
      setSaveFailed(expected !== undefined && current !== expected)
      setEnabled(current)
      setPhase('ready')
    } catch {
      if (!signal.aborted) setPhase('retry')
    } finally {
      if (!signal.aborted) requestInFlight.current = false
    }
  }

  React.useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void load(controller.signal)
    return () => {
      controller.abort()
      lifetime.current = null
    }
  }, [sessionId])

  const toggle = async () => {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || requestInFlight.current) return
    setSaveFailed(false)
    if (phase === 'retry') {
      await load(signal)
      return
    }
    if (phase !== 'ready') return

    requestInFlight.current = true
    setPhase('saving')
    const expected = !enabled
    try {
      const current = await clientApi.setSessionMode(sessionId, expected, requestSignal(signal))
      if (signal.aborted) return
      setEnabled(current)
      setPhase('ready')
    } catch {
      if (signal.aborted) return
      // An interrupted response does not prove that the Host rejected the write.
      setSaveFailed(true)
      await load(signal, expected)
    } finally {
      if (!signal.aborted) requestInFlight.current = false
    }
  }

  const busy = phase === 'loading' || phase === 'saving'
  const activityDelayed = enabled && availability !== 'available'
  const marker = phase === 'retry' || saveFailed || (activityDelayed && availability !== 'loading')
    ? 'warning'
    : busy || activityDelayed ? 'waiting' : null
  const hint = phase === 'ready' ? t(enabled ? 'mode.on' : 'mode.off') : t(`mode.${phase}`)
  const activityText = [
    availability === 'available' ? null : t(`activity.${availability}`),
    availability === 'available' || status !== 'none' ? t(`status.${status}`) : null,
  ].filter(Boolean).join(' · ')
  const details = [saveFailed ? t('mode.saveFailed') : null, hint, enabled ? activityText : null].filter(Boolean).join(' · ')

  return h(
    React.Fragment,
    null,
    h('button', {
      type: 'button',
      className: 'aml-composer-pill',
      title: details,
      'aria-pressed': phase === 'ready' || phase === 'saving' ? enabled : undefined,
      'aria-busy': busy || undefined,
      'aria-disabled': busy || undefined,
      'aria-describedby': detailsId,
      'data-workflow-status': enabled ? status : 'none',
      'data-workflow-fresh': enabled && availability === 'available' ? 'true' : undefined,
      onClick: () => void toggle(),
    }, 'AIMatterLab', marker ? h('svg', {
      className: 'aml-pill-marker', viewBox: '0 0 12 12', 'aria-hidden': true,
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round',
    }, marker === 'warning'
      ? h('path', { d: 'M6 3v3.5M6 9v.3' })
      : h('path', { d: 'M2 6h.4M5.8 6h.4M9.6 6h.4' })) : null),
    h('span', { id: detailsId, className: 'aml-pill-status', role: 'status' }, details),
  )
}
