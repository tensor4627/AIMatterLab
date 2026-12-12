import * as ReactModule from 'react'
import { getStoreSnapshot, subscribeStore } from './api.ts'

export const React = ReactModule
export const h = ReactModule.createElement

export function useClientStore(sessionId?: string) {
  const [snapshot, setSnapshot] = React.useState(getStoreSnapshot)
  React.useEffect(() => {
    const update = () => setSnapshot(getStoreSnapshot())
    const unsubscribe = subscribeStore(update, sessionId)
    update()
    return unsubscribe
  }, [sessionId])
  return snapshot
}

export interface SlotRegistrationOptions {
  readonly name: string
  readonly id?: string
  readonly key?: string
  readonly order?: number
  readonly label?: string | (() => string)
  readonly inject?: (...args: any[]) => Record<string, unknown>
}

export interface ClientSlotsService {
  inject(slotName: string, factory: () => (() => void) | void): () => void
  register(options: SlotRegistrationOptions, component: (props: any) => any): () => void
}

export interface ClientSessionsService {
  scope?(sessionId: string): {
    get?<T = unknown>(serviceName: string): T | undefined
  } | undefined
}

export interface ClientContext {
  readonly slots: ClientSlotsService
  readonly sessions?: ClientSessionsService
  readonly effect?: (callback: () => void | (() => void), label?: string) => () => void
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return iso
  const d = new Date(t)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
