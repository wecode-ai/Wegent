import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type {
  RuntimeConversationItem,
  RuntimeConversationTurn,
} from '@wegent/chat-core/runtime-conversation'
import {
  createLastHistoryIndex,
  isRuntimeRateLimitWaitBlock,
} from '@wegent/chat-core/runtime-conversation-turns'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  getRuntimeConversationTurns,
  subscribeRuntimeConversation,
} from './runtimeConversationCache'

export function useRuntimeTaskRateLimitWait(address: RuntimeTaskAddress): boolean {
  const stableAddress = useMemo(
    () => ({ deviceId: address.deviceId, taskId: address.taskId }),
    [address.deviceId, address.taskId]
  )
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeRuntimeConversation(stableAddress, listener, { retainWhileSubscribed: false }),
    [stableAddress]
  )
  const getSnapshot = useCallback(
    () => isRuntimeTaskRateLimitWaiting(stableAddress),
    [stableAddress]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

// Streaming replaces the live tail. Keep the index for the immutable prefix,
// but avoid allocating cache entries for the common short, copied arrays.
function historyHas<T>(matches: (row: T) => boolean) {
  const lastMatch = createLastHistoryIndex(matches)
  return (rows: T[]) => (rows.length <= 8 ? rows.some(matches) : lastMatch(rows) >= 0)
}

const hasWaitingItem = historyHas<RuntimeConversationItem>(
  item => item.type === 'block' && isRuntimeRateLimitWaitBlock(item.block)
)

const hasWaitingTurn = historyHas<RuntimeConversationTurn>(
  turn => (turn.status === 'streaming' || turn.status === 'pending') && hasWaitingItem(turn.items)
)

export function isRuntimeTaskRateLimitWaiting(address: RuntimeTaskAddress): boolean {
  return hasWaitingTurn(getRuntimeConversationTurns(address))
}
