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
  readCollapsibleKeys: () => ReadonlySet<string>,
  unread: ReadonlySet<string>,
  selected?: string | null
) {
  const lifecycleStore = useRuntimeTaskLifecycleReadStore()
  const [snapshot, setSnapshot] = useState<CollapsedReadConversations>(() => ({
    scope,
    keys: new Set(),
  }))
  const hasCollapsedKeys = snapshot.scope === scope && snapshot.keys.size > 0
  const lifecycleSnapshot = useRuntimeTaskSidebarSnapshot(hasCollapsedKeys)
  const filterKeys = useCallback(
    (keys: ReadonlySet<string>, live: typeof lifecycleSnapshot) => {
      const candidates = readCollapsibleKeys()
      const keep = (key: string) =>
        key !== selected &&
        !unread.has(key) &&
        candidates.has(key) &&
        !live.busyTaskKeys.has(key) &&
        !live.waitingTaskKeys.has(key)
      let remaining: Set<string> | undefined
      for (const key of keys) {
        if (keep(key)) continue
        remaining ??= new Set(keys)
        remaining.delete(key)
      }
      return remaining ?? keys
    },
    [readCollapsibleKeys, selected, unread]
  )
  // Once a conversation returns, it stays visible until the next explicit collapse.
  const keys = hasCollapsedKeys ? filterKeys(snapshot.keys, lifecycleSnapshot) : snapshot.keys
  const current =
    snapshot.scope !== scope
      ? { scope, keys: new Set<string>() }
      : keys === snapshot.keys
        ? snapshot
        : { scope, keys }
  if (current !== snapshot) setSnapshot(current)

  const collapseReadConversations = useCallback(() => {
    setSnapshot({
      scope,
      keys: filterKeys(readCollapsibleKeys(), lifecycleStore.getSidebarSnapshot()),
    })
  }, [lifecycleStore, scope, readCollapsibleKeys, filterKeys])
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
