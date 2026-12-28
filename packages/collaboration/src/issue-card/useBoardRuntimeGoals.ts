import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { RuntimeTaskAddress } from '@wegent/chat-core/runtime'
import type { RuntimeGoal } from '@wegent/chat-core/runtime-stream-types'
import type { createRuntimeConversationApi } from '@wegent/chat-core/runtime-conversation-api'

type GoalApi = Pick<ReturnType<typeof createRuntimeConversationApi>, 'getRuntimeGoal'>
type GoalState = { goal: RuntimeGoal | null; error: string | null }
const addressKey = (address: RuntimeTaskAddress) =>
  JSON.stringify([address.deviceId, address.taskId])

// Live goals belong to the provider. Share concurrent reads only, so reopening
// a card or retrying a failed goal always gets a fresh provider projection.
function createGoalQueue(api: GoalApi) {
  type Response = ReturnType<GoalApi['getRuntimeGoal']>
  const pending = new Map<string, { request: Response; consumers: Set<AbortSignal> }>()
  const waiting = new Set<() => void>()
  let active = 0
  return (address: RuntimeTaskAddress, signal: AbortSignal) => {
    const key = addressKey(address)
    const existing = pending.get(key)
    if (existing) {
      existing.consumers.add(signal)
      return existing.request
    }
    const consumers = new Set([signal])
    const slot = new Promise<void>(resolve => {
      if (active < 4) {
        active++
        resolve()
      } else waiting.add(resolve)
    })
    const request = slot
      .then(() => {
        if (![...consumers].some(consumer => !consumer.aborted))
          throw new DOMException('Aborted', 'AbortError')
        return api.getRuntimeGoal({ address })
      })
      .finally(() => {
        pending.delete(key)
        const next = waiting.values().next().value
        if (next) {
          waiting.delete(next)
          next()
        } else active--
      })
    pending.set(key, { request, consumers })
    return request
  }
}
const queues = new WeakMap<GoalApi, ReturnType<typeof createGoalQueue>>()

/** Address-scoped goal data for the shared board title and progress popup. */
export function useBoardRuntimeGoals(
  api: GoalApi,
  addresses: RuntimeTaskAddress[],
  loadFailedText: string
) {
  const addressesKey = JSON.stringify([
    ...new Map(addresses.map(address => [addressKey(address), address])).values(),
  ])
  const resource = useMemo(
    () =>
      createAsyncResource(addressesKey, async signal => {
        let queue = queues.get(api)
        if (!queue) queues.set(api, (queue = createGoalQueue(api)))
        const read = queue
        const requested: RuntimeTaskAddress[] = JSON.parse(addressesKey)
        const entries = await Promise.all(
          requested.map(async (address): Promise<readonly [string, GoalState]> => {
            try {
              const response = await read(address, signal)
              if (!response.accepted) throw new Error(response.error || loadFailedText)
              return [addressKey(address), { goal: response.goal, error: null }] as const
            } catch (cause) {
              return [
                addressKey(address),
                { goal: null, error: cause instanceof Error ? cause.message : String(cause) },
              ] as const
            }
          })
        )
        return Object.fromEntries(entries)
      }),
    [api, addressesKey, loadFailedText]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const current = snapshot.status === 'ready' ? snapshot.data : null
  const retry = useCallback(() => {
    void resource.reload()
  }, [resource])
  return {
    get: (address: RuntimeTaskAddress) => current?.[addressKey(address)],
    retry,
  }
}
