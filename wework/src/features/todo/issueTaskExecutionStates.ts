import { useCallback, useContext } from 'react'
import type { SharedIssueDetailTaskExecutionState } from '@wegent/collaboration'
import {
  getRuntimeTaskLifecycleKey,
  type RuntimeTaskLifecycleStoreSnapshot,
} from '@/features/workbench/runtimeTaskLifecycle'
import { RuntimeTaskLifecycleContext } from '@/features/workbench/runtimeTaskLifecycle/internalContext'
import { runtimeTaskTrackingExecutionStatus } from '@/features/workbench/runtimeTaskLifecycle/projection'
import type { RuntimeTaskAddress } from '@/types/api'

export function useIssueTaskLifecycleLookup(
  snapshot: RuntimeTaskLifecycleStoreSnapshot | undefined
) {
  const store = useContext(RuntimeTaskLifecycleContext)
  return useCallback(
    (address: RuntimeTaskAddress) => {
      const current = snapshot ?? store?.getSnapshot()
      if (!current) return undefined
      return store
        ? store.selectTask(current, address)
        : current.tasks.get(getRuntimeTaskLifecycleKey(address))
    },
    [snapshot, store]
  )
}

export function useIssueTaskExecutionStates(
  snapshot: RuntimeTaskLifecycleStoreSnapshot | undefined
) {
  const getLifecycle = useIssueTaskLifecycleLookup(snapshot)
  return useCallback(
    (bindings: readonly { id: string | number; deviceId: string; taskId: string }[]) => {
      const states: Record<string, SharedIssueDetailTaskExecutionState> = {}
      for (const { id, deviceId, taskId } of bindings) {
        const lifecycle = getLifecycle({ deviceId, taskId })
        if (!lifecycle) continue
        const status = runtimeTaskTrackingExecutionStatus(lifecycle)
        const interaction = lifecycle.interactionStatus
        if (!status && !interaction) continue
        states[String(id)] = {
          status: status === 'archived' ? 'succeeded' : (status ?? 'unknown'),
          waitingForUserInput:
            interaction === 'waitingForUserInput' || interaction === 'awaitingUserReply',
        }
      }
      return states
    },
    [getLifecycle]
  )
}
