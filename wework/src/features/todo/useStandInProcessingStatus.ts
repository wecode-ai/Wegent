import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { StandInExecutorApi, StandInProcessingStatus } from '@/api/standIn'

interface ProcessingSnapshot {
  status: StandInProcessingStatus | null
  error: string | null
}

function retainFeedbackAttention(
  status: StandInProcessingStatus,
  previous: StandInProcessingStatus | null | undefined
): StandInProcessingStatus {
  const attention = status.feedbackAttention
  const errors = attention?.errors
  const prior = previous?.feedbackAttention
  if (!errors || !prior || errors.owner) return status
  return {
    ...status,
    feedbackAttention: {
      ...attention,
      ...(errors.issueDeleted && errors.issueDeleted !== 'permission_denied'
        ? { issueDeletedByRole: prior.issueDeletedByRole }
        : {}),
      ...(errors.issueRetentionGaps && errors.issueRetentionGaps !== 'permission_denied'
        ? { issueRetentionGapsByRole: prior.issueRetentionGapsByRole }
        : {}),
      ...(errors.dingTalk && errors.dingTalk !== 'permission_denied'
        ? {
            dingTalkAmbiguousCount: prior.dingTalkAmbiguousCount,
            dingTalkDeletedCount: prior.dingTalkDeletedCount,
          }
        : {}),
    },
  }
}

export function useStandInProcessingStatus(
  api: StandInExecutorApi | undefined,
  userId: number,
  deviceId: string,
  enabled: boolean
) {
  const resource = useMemo(() => {
    const scoped = createAsyncResource<ProcessingSnapshot>(
      JSON.stringify([userId, deviceId]),
      async (): Promise<ProcessingSnapshot> => {
        const status = await api!.processingStatus(userId, deviceId)
        return {
          status: retainFeedbackAttention(status, scoped.getSnapshot().data?.status),
          error: null,
        }
      },
      { refreshIntervalMs: 15_000, refreshIntervalMode: 'after-settle', refreshOnSubscribe: true }
    )
    return scoped
  }, [api, userId, deviceId])
  const query = useSyncExternalStore(
    api && enabled ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const setStatus = useCallback(
    (status: StandInProcessingStatus) => {
      resource.update(previous => ({
        status: retainFeedbackAttention(status, previous?.status),
        error:
          resource.getSnapshot().status === 'error'
            ? getStandInErrorMessage(resource.getSnapshot().error)
            : (previous?.error ?? null),
      }))
    },
    [resource]
  )
  const setError = useCallback(
    (error: string | null) => {
      resource.update(previous => ({ status: previous?.status ?? null, error }))
    },
    [resource]
  )
  return {
    status: enabled ? (query.data?.status ?? null) : null,
    error: enabled
      ? query.status === 'error'
        ? getStandInErrorMessage(query.error)
        : (query.data?.error ?? null)
      : null,
    setStatus,
    setError,
    reload: resource.reload,
    refreshing: query.status === 'loading',
  }
}
