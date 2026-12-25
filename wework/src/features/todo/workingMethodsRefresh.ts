import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeTaskAddress } from '@/types/api'

// The settings page owns the subscription, so closing the conversation does not
// lose a turn that finishes in the background. A new review replaces the old one.
export function createWorkingMethodsRefresh(
  store: Pick<RuntimeTaskLifecycleStore, 'getTask' | 'subscribeTask'> | null
) {
  const listeners = new Set<() => void>()
  let review: RuntimeTaskAddress | undefined
  let lastTurn: string | undefined
  let release: (() => void) | undefined

  function observe() {
    if (!store || !review || release || !listeners.size) return
    const address = review
    const check = () => {
      if (address !== review) return
      const state = store.getTask(address)
      if (!state || state.interactionStatus || state.sendCancelled) return
      const { turn } = state
      if (
        !turn.latestId ||
        turn.latestId === lastTurn ||
        turn.active ||
        turn.outcome !== 'succeeded'
      )
        return
      lastTurn = turn.latestId
      for (const refresh of [...listeners]) refresh()
    }
    release = store.subscribeTask(address, check)
    check()
  }

  return {
    onReviewAddress(address: RuntimeTaskAddress) {
      if (review?.deviceId === address.deviceId && review.taskId === address.taskId) return
      release?.()
      release = undefined
      review = address
      lastTurn = undefined
      observe()
    },
    subscribeWorkingMethods(refresh: () => void) {
      listeners.add(refresh)
      observe()
      return () => {
        listeners.delete(refresh)
        if (listeners.size) return
        release?.()
        release = undefined
      }
    },
  }
}
