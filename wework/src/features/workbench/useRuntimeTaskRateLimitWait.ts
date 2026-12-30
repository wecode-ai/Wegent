import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  createHistoryFold,
  isRuntimeRateLimitWaitBlock,
} from '@wegent/chat-core/runtime-conversation-turns'
import type { RuntimeConversationItem, RuntimeConversationTurn } from '@/types/workbench'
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

// Reuse immutable prefixes across stream updates. A merge can also publish a
// multi-row tail that several subscribers read before it becomes a prefix.
function createHistorySome<T>(matches: (row: T) => boolean) {
  const batches = new WeakMap<T[], boolean>()
  function some(rows: T[]): boolean {
    if (rows.length <= 1) return rows.length === 1 && matches(rows[0])
    const cached = batches.get(rows)
    if (cached !== undefined) return cached
    const result = rows.some(matches)
    batches.set(rows, result)
    return result
  }
  const fold = createHistoryFold<T, boolean>((rows, previous) => previous || some(rows))
  return (rows: T[]) => {
    const { index, tail } = fold(rows)
    return index || some(tail)
  }
}

const hasWaitItem = createHistorySome<RuntimeConversationItem>(
  item => item.type === 'block' && isRuntimeRateLimitWaitBlock(item.block)
)
const hasWaitingTurn = createHistorySome<RuntimeConversationTurn>(
  ({ status, items }) => (status === 'streaming' || status === 'pending') && hasWaitItem(items)
)

export function isRuntimeTaskRateLimitWaiting(address: RuntimeTaskAddress): boolean {
  return hasWaitingTurn(getRuntimeConversationTurns(address))
}
