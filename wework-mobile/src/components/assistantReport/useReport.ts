import { useEffect, useMemo, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  subscribeIdleResource,
} from '../../../../packages/chat-core/src/async-resource'
import {
  buildReport,
  reportWindow,
  type Period,
} from '../../../../wework/src/features/todo/standInReportModel'
import { useStandInRunHistory } from '../../../../wework/src/features/todo/useStandInRunHistory'
import { loadAssistantReport, type ReportSnapshot } from '@/services/assistantReport'
import {
  canReadAssistantDevice,
  findAssistantDevice,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import { assistantKey } from '../AssistantSession'
import type { ReportActions } from './ReportDetail'

const empty: ReportSnapshot['items'] = []
export type ReportProps = ReportActions & {
  assistant: MobileAssistant
  active: boolean
  top: number
  bottom: number
  onSwitch(assistant: MobileAssistant): void
  onBack(): void
}

export function useReport(
  { api, assistant, devices, active }: ReportProps,
  period: Period,
  cache: Map<string, ReportSnapshot>
) {
  const offline = !canReadAssistantDevice(findAssistantDevice(devices, assistant.deviceId))
  const [now, setNow] = useState(() => Date.now())
  const key = assistantKey(assistant)
  const [current, showCurrent] = useState<ReportSnapshot>()
  // Directory updates should only affect the next explicit read.
  const input = useRef({ assistant, devices })
  useLayoutEffect(() => {
    input.current = { assistant, devices }
  }, [assistant, devices])
  const resource = useMemo(
    () =>
      createAsyncResource(
        key,
        async signal => {
          const { assistant, devices } = input.current
          const result = await loadAssistantReport(api, assistant, devices, signal, showCurrent)
          if (result.failure && !result.items.length) throw result.failure
          return result
        },
        {
          initialData: cache.get(key),
          success(data) {
            showCurrent(undefined)
            if (!data.failure) {
              cache.delete(key)
              cache.set(key, data)
              if (cache.size > 4) cache.delete(cache.keys().next().value!)
            }
            setNow(Date.now())
          },
        }
      ),
    [api, key, cache]
  )
  const snapshot = useSyncExternalStore(
    !offline && active ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot
  )
  const data = snapshot.data ?? current
  const items = data?.items ?? empty
  const start = reportWindow(period, now).start
  const history = useStandInRunHistory(
    {
      items,
      userId: assistant.ownerId,
      roleId: assistant.id,
      standInApi: api,
      offline: offline || !active || !snapshot.settled,
    },
    start
  )
  const report = useMemo(
    () => buildReport(items, period, now, history.data, offline),
    [items, period, now, history.data, offline]
  )
  const { live } = report
  useEffect(() => {
    if (!active) return
    const remaining = reportWindow('today', now).end - Date.now()
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(1, live && !offline ? Math.min(60000, remaining) : remaining)
    )
    return () => clearTimeout(timer)
  }, [active, now, offline, live])
  return {
    report,
    items,
    offline,
    refresh: () => {
      if (resource.hasSubscribers()) void resource.reload()
    },
    history,
    loading: !offline && (!snapshot.settled || snapshot.status === 'loading' || history.loading),
    failure: snapshot.error ?? data?.failure,
    hasSnapshot: !!data,
  }
}
