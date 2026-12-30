import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'

export interface DesktopSidebarPriorityAttentionIndex {
  hasNativeWaiting: boolean
  reminderKeys: ReadonlySet<string>
  lifecycleKeys: ReadonlySet<string>
}

export function setsIntersect(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left]
  for (const key of smaller) {
    if (larger.has(key)) return true
  }
  return false
}

export interface PriorityLifecycleAttentionSource {
  getNeedsAttention: () => boolean
  subscribe: (listener: () => void) => () => void
}

/** Incrementally tracks whether any sidebar task is running or waiting using subscribeTaskChanges. */
export function createPriorityLifecycleAttentionSource(
  lifecycleKeys: ReadonlySet<string>,
  lifecycleStore: RuntimeTaskLifecycleStore
): PriorityLifecycleAttentionSource {
  const matchedKeys = new Set<string>()
  const listeners = new Set<() => void>()
  let observedLifecycle = lifecycleStore.getSidebarSnapshot()
  let observedTasks = lifecycleStore.getSnapshot().tasks
  let stopLifecycle: (() => void) | undefined

  function seedMatches(lifecycle: ReturnType<RuntimeTaskLifecycleStore['getSidebarSnapshot']>) {
    matchedKeys.clear()
    for (const set of [lifecycle.runningTaskKeys, lifecycle.waitingTaskKeys]) {
      const [smaller, larger] =
        set.size <= lifecycleKeys.size ? [set, lifecycleKeys] : [lifecycleKeys, set]
      for (const key of smaller) {
        if (larger.has(key)) matchedKeys.add(key)
      }
    }
  }

  function applyChangedKeys(
    keys: Iterable<string>,
    lifecycle: ReturnType<RuntimeTaskLifecycleStore['getSidebarSnapshot']>
  ) {
    const hadAttention = matchedKeys.size > 0
    for (const key of keys) {
      if (!lifecycleKeys.has(key)) continue
      if (lifecycle.runningTaskKeys.has(key) || lifecycle.waitingTaskKeys.has(key)) {
        matchedKeys.add(key)
      } else {
        matchedKeys.delete(key)
      }
    }
    if (matchedKeys.size > 0 !== hadAttention) {
      listeners.forEach(listener => listener())
    }
  }

  function synchronize() {
    const nextLifecycle = lifecycleStore.getSidebarSnapshot()
    observedTasks = lifecycleStore.getSnapshot().tasks
    if (nextLifecycle === observedLifecycle) return
    observedLifecycle = nextLifecycle
    const hadAttention = matchedKeys.size > 0
    seedMatches(nextLifecycle)
    if (matchedKeys.size > 0 !== hadAttention) {
      listeners.forEach(listener => listener())
    }
  }

  seedMatches(observedLifecycle)

  return {
    getNeedsAttention: () => matchedKeys.size > 0,
    subscribe(listener) {
      if (!lifecycleKeys.size) return subscribeIdleResource()
      listeners.add(listener)
      if (!stopLifecycle) {
        stopLifecycle = lifecycleStore.subscribeTaskChanges((keys, before, after) => {
          // General lifecycle listeners can publish another change before this event arrives.
          if (before !== observedTasks || after !== lifecycleStore.getSnapshot().tasks) {
            synchronize()
            return
          }
          const nextLifecycle = lifecycleStore.getSidebarSnapshot()
          observedTasks = after
          if (nextLifecycle === observedLifecycle) return
          observedLifecycle = nextLifecycle
          applyChangedKeys(keys, nextLifecycle)
        })
        synchronize()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        stopLifecycle?.()
        stopLifecycle = undefined
      }
    },
  }
}
