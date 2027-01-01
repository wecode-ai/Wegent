import { ProjectAssignmentCountContext } from '@/features/notifications/RuntimeInteractionsContext'
import { useContext, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import type { CloudConnectionContextValue } from '@/features/cloud-connection/CloudConnectionContext'
import { ISSUE_ASSIGNMENTS_CHANGED } from './issueAssignmentEvents'
import { useCloudIssueApis } from './useCloudIssueApis'

export function useIssueAssignmentCount(cloud: CloudConnectionContextValue, enabled: boolean) {
  const projects = useContext(ProjectAssignmentCountContext)
  const readAt = projects?.independentReadAt
  const personal = useCloudIssueApis(cloud)?.personal
  const resource = useMemo(
    () =>
      enabled && personal
        ? createAsyncResource(
            'issue-assignment-count',
            signal => personal.independentAssignmentCount(signal, readAt),
            { delayMs: 180 }
          )
        : null,
    [enabled, personal, readAt]
  )
  const lastFocusRefresh = useRef(0)
  useDOMEvent('window', ISSUE_ASSIGNMENTS_CHANGED, () => void resource?.reload(), {
    enabled: Boolean(resource),
  })
  useDOMEvent(
    'window',
    'focus',
    () => {
      if (!resource || Date.now() - lastFocusRefresh.current < 30_000) return
      lastFocusRefresh.current = Date.now()
      void resource.reload()
    },
    { enabled: Boolean(resource) }
  )
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const independent = !personal ? 0 : snapshot.error ? undefined : snapshot.data?.unlinked_count
  const latest = snapshot.data?.latest_assigned_ms ?? undefined
  return useMemo(() => {
    if (!enabled || !projects) return null
    const total = projects.count + (independent ?? 0)
    const count =
      projects.complete && independent != null ? total : total > 0 ? (`${total}+` as const) : null
    return { count, markAllRead: () => projects.markAllRead(latest) }
  }, [enabled, projects, independent, latest])
}
