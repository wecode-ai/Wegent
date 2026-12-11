import { useCallback, useEffect, useMemo, useState } from 'react'
import { generateMessageId, type UnifiedMessage } from '@wegent/chat-core'

export type GuidanceStatus = 'pending' | 'queued' | 'sending' | 'failed' | 'applied' | 'expired'

export interface GuidanceQueueItem {
  taskId: number
  subtaskId: number
  guidanceId: string
  content: string
  status: GuidanceStatus
  createdAt: number
  error?: string
  requiresManualSend?: boolean
}

export interface EnqueueGuidanceInput {
  taskId: number
  subtaskId: number
  guidanceId: string
  content: string
}

interface UseGuidanceQueueOptions {
  taskId?: number | null
  activeSubtaskId?: number | null
  turnSettled?: boolean
  messages?: ReadonlyMap<string, UnifiedMessage>
}

export function useGuidanceQueue({
  taskId,
  activeSubtaskId,
  turnSettled,
  messages,
}: UseGuidanceQueueOptions) {
  const [guidanceQueue, setGuidanceQueue] = useState<GuidanceQueueItem[]>([])

  const enqueueGuidance = useCallback((input: EnqueueGuidanceInput) => {
    const item: GuidanceQueueItem = {
      ...input,
      status: 'pending',
      createdAt: Date.now(),
    }

    setGuidanceQueue(current => [...current, item])
    return item
  }, [])

  const updateGuidance = useCallback(
    (guidanceId: string, updater: (item: GuidanceQueueItem) => GuidanceQueueItem) => {
      setGuidanceQueue(current =>
        current.map(item => (item.guidanceId === guidanceId ? updater(item) : item))
      )
    },
    []
  )

  const markGuidanceSending = useCallback(
    (guidanceId: string) => {
      updateGuidance(guidanceId, item => ({ ...item, status: 'sending', error: undefined }))
    },
    [updateGuidance]
  )

  const markGuidanceQueued = useCallback(
    (guidanceId: string) => {
      updateGuidance(guidanceId, item =>
        item.status === 'sending' ? { ...item, status: 'queued', error: undefined } : item
      )
    },
    [updateGuidance]
  )

  const markGuidanceFailed = useCallback(
    (guidanceId: string, error?: string) => {
      updateGuidance(guidanceId, item =>
        item.status === 'sending' ? { ...item, status: 'failed', error } : item
      )
    },
    [updateGuidance]
  )

  const markGuidanceApplied = useCallback((guidanceId: string) => {
    setGuidanceQueue(current => current.filter(item => item.guidanceId !== guidanceId))
  }, [])

  const markGuidanceExpired = useCallback(
    (guidanceId: string, error?: string, requiresManualSend?: boolean) => {
      updateGuidance(guidanceId, item => ({
        ...item,
        status: 'expired',
        error,
        requiresManualSend: item.requiresManualSend || requiresManualSend,
      }))
    },
    [updateGuidance]
  )

  const cancelGuidance = useCallback((guidanceId: string) => {
    setGuidanceQueue(current =>
      current.filter(item => item.guidanceId !== guidanceId || item.status === 'sending')
    )
  }, [])

  const removeExpiredGuidance = useCallback((guidanceId?: string) => {
    setGuidanceQueue(current =>
      current.filter(item =>
        guidanceId ? item.guidanceId !== guidanceId : item.status !== 'expired'
      )
    )
  }, [])

  const selectedGuidance = useMemo(
    () => guidanceQueue.filter(item => item.taskId === taskId && item.status !== 'applied'),
    [guidanceQueue, taskId]
  )
  const appliedIds = useMemo(() => {
    if (!selectedGuidance.length || !messages) return null
    const ids = new Set<string>()
    for (const item of selectedGuidance) {
      const blocks = messages.get(generateMessageId('ai', item.subtaskId))?.result?.blocks
      if (
        blocks?.some(block => block.type === 'guidance' && block.guidance_id === item.guidanceId)
      ) {
        ids.add(item.guidanceId)
      }
    }
    return ids
  }, [messages, selectedGuidance])

  useEffect(() => {
    if (appliedIds?.size) {
      setGuidanceQueue(current => current.filter(item => !appliedIds.has(item.guidanceId)))
    }
  }, [appliedIds])

  const activeGuidanceQueue = useMemo(
    () =>
      selectedGuidance
        .filter(item => !appliedIds?.has(item.guidanceId))
        .map(item => {
          const leftTurn = turnSettled || (activeSubtaskId && item.subtaskId !== activeSubtaskId)
          if (leftTurn && (item.status === 'queued' || item.status === 'sending')) {
            // A terminal snapshot can omit the live receipt. Only an explicit
            // expiration can authorize automatic forwarding.
            return { ...item, status: 'expired' as const, requiresManualSend: true }
          }
          return item
        }),
    [selectedGuidance, appliedIds, activeSubtaskId, turnSettled]
  )

  const expiredGuidance = useMemo(
    () => activeGuidanceQueue.filter(item => item.status === 'expired'),
    [activeGuidanceQueue]
  )

  return {
    guidanceQueue,
    activeGuidanceQueue,
    expiredGuidance,
    enqueueGuidance,
    markGuidanceSending,
    markGuidanceQueued,
    markGuidanceFailed,
    markGuidanceApplied,
    markGuidanceExpired,
    cancelGuidance,
    removeExpiredGuidance,
    enqueue: enqueueGuidance,
    markSending: markGuidanceSending,
    markQueued: markGuidanceQueued,
    markFailed: markGuidanceFailed,
    markApplied: markGuidanceApplied,
    markExpired: markGuidanceExpired,
  }
}
