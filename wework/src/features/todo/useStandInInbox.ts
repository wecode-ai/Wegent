import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { dequal } from 'dequal'
import { useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { StandInExecutorApi, StandInInboxWork } from '@/api/standIn'

export { inboxRuntimeItem } from './standInInboxItem'

const emptyItems: StandInInboxWork[] = []

export function useStandInInbox(
  api: StandInExecutorApi | undefined,
  userId: number,
  deviceId?: string,
  enabled = true,
  connectionScope = '',
  poll = true
) {
  const scope = `${userId}:${deviceId}`
  const resourceScope = JSON.stringify([connectionScope, userId, deviceId])
  const resource = useMemo(() => {
    type Inbox = Awaited<ReturnType<StandInExecutorApi['inbox']>>
    const inbox: ReturnType<typeof createAsyncResource<Inbox>> = createAsyncResource(
      resourceScope,
      async () => {
        try {
          const response = await api!.inbox(userId, deviceId!)
          const previous = inbox.getSnapshot().data?.items ?? emptyItems
          return dequal(previous, response.items) ? { ...response, items: previous } : response
        } catch (error) {
          reportStandInError('load_inbox', error, deviceId)
          throw error
        }
      },
      {
        refreshIntervalMs: poll ? 3000 : undefined,
        refreshIntervalMode: 'after-settle',
        refreshOnSubscribe: true,
      }
    )
    return inbox
  }, [api, userId, deviceId, resourceScope, poll])
  const query = useSyncExternalStore(
    api && deviceId && (enabled || resource.getSnapshot().status === 'loading')
      ? resource.subscribe
      : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const refresh = () => {
    if (enabled && api && deviceId) void resource.reload()
  }
  return {
    ...query.data,
    scope: query.data ? scope : undefined,
    items: query.data?.items ?? emptyItems,
    sourceErrors: query.data?.sourceErrors ?? [],
    error:
      query.status === 'error'
        ? getStandInErrorMessage(query.error, 'load_assistant_inbox_failed')
        : null,
    refresh,
  }
}
