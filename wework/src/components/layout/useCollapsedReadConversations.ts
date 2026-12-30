import { useCallback, useState } from 'react'
import {
  useRuntimeTaskLifecycleReadStore,
  useRuntimeTaskSidebarSnapshot,
} from '@/features/workbench/runtimeTaskLifecycle'

interface CollapsedReadConversations {
  scope: string
  keys: ReadonlySet<string>
}

export function useCollapsedReadConversations(
  scope: string,
  taskKeys: ReadonlySet<string>,
  staticKeepVisibleTaskKeys: ReadonlySet<string>
) {
  const lifecycleStore = useRuntimeTaskLifecycleReadStore()
  const [snapshot, setSnapshot] = useState<CollapsedReadConversations>(() => ({
    scope,
    keys: new Set(),
  }))
  const hasCollapsedKeys = snapshot.scope === scope && snapshot.keys.size > 0
  const { busyTaskKeys, waitingTaskKeys } = useRuntimeTaskSidebarSnapshot(hasCollapsedKeys)
  let current = snapshot
  if (snapshot.scope !== scope) {
    current = { scope, keys: new Set() }
  } else if (
    hasCollapsedKeys &&
    [...snapshot.keys].some(
      key =>
        staticKeepVisibleTaskKeys.has(key) ||
        busyTaskKeys.has(key) ||
        waitingTaskKeys.has(key) ||
        !taskKeys.has(key)
    )
  ) {
    // Once a conversation returns, becoming read or idle must not hide it again until
    // the next explicit collapse action.
    current = {
      scope,
      keys: new Set(
        [...snapshot.keys].filter(
          key =>
            taskKeys.has(key) &&
            !staticKeepVisibleTaskKeys.has(key) &&
            !busyTaskKeys.has(key) &&
            !waitingTaskKeys.has(key)
        )
      ),
    }
  }
  if (current !== snapshot) setSnapshot(current)

  const collapseReadConversations = useCallback(() => {
    const liveSidebar = lifecycleStore.getSidebarSnapshot()
    setSnapshot({
      scope,
      keys: new Set(
        [...taskKeys].filter(
          key =>
            !staticKeepVisibleTaskKeys.has(key) &&
            !liveSidebar.busyTaskKeys.has(key) &&
            !liveSidebar.waitingTaskKeys.has(key)
        )
      ),
    })
  }, [lifecycleStore, scope, taskKeys, staticKeepVisibleTaskKeys])
  const expandReadConversations = useCallback(
    (keys?: ReadonlySet<string>) => {
      setSnapshot(previous => ({
        scope,
        keys:
          keys && previous.scope === scope
            ? new Set([...previous.keys].filter(key => !keys.has(key)))
            : new Set(),
      }))
    },
    [scope]
  )

  return {
    collapsedReadTaskKeys: current.keys,
    collapseReadConversations,
    expandReadConversations,
  }
}
