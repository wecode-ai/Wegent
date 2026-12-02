import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { useSyncExternalStore } from 'react'
import { listLocalWorkspaceOpeners } from '@/lib/local-terminal'

let refreshWindowsShortcutsForNextLoad = false
const resource = createAsyncResource(
  'local-workspace-openers',
  () => {
    const refreshWindowsShortcuts = refreshWindowsShortcutsForNextLoad
    refreshWindowsShortcutsForNextLoad = false
    return listLocalWorkspaceOpeners(refreshWindowsShortcuts)
  },
  {
    refreshOnSubscribe: true,
  }
)
let lastFocusRefreshAt = 0

export function useLocalWorkspaceOpeners(enabled: boolean) {
  const refresh = () => {
    refreshWindowsShortcutsForNextLoad = true
    return resource.reload()
  }
  useWindowEvent('focus', () => {
    if (!enabled || Date.now() - lastFocusRefreshAt < 30_000) return
    lastFocusRefreshAt = Date.now()
    void refresh()
  })
  const snapshot = useSyncExternalStore(
    enabled ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    resource.getSnapshot
  )
  return {
    ...snapshot,
    failure: snapshot.status === 'error' ? snapshot : undefined,
    refresh,
  }
}
