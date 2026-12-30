import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import type { TFunction } from 'i18next'
import { useSyncExternalStore } from 'react'
import { listLocalWorkspaceOpeners } from '@/lib/local-terminal'
import { operationErrorReason } from '@/lib/operation-error'
import { workspaceOpenersLoadErrorMessage } from '@/lib/workspace-opener-errors'

let refreshWindowsShortcutsForNextLoad = false
const resource = createAsyncResource(
  'local-workspace-openers',
  async () => {
    const refreshWindowsShortcuts = refreshWindowsShortcutsForNextLoad
    refreshWindowsShortcutsForNextLoad = false
    const openers = await listLocalWorkspaceOpeners(refreshWindowsShortcuts)
    return { openers, shortcutError: openers.find(opener => opener.shortcutError)?.shortcutError }
  },
  {
    refreshOnSubscribe: true,
    failure: error => {
      console.warn(
        '[WorkspaceOpeners] App discovery failed',
        operationErrorReason(error) ?? 'unknown'
      )
    },
  }
)
let lastFocusRefreshAt = 0

export function useLocalWorkspaceOpeners(enabled: boolean, t: TFunction) {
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
  const failure = enabled && snapshot.status === 'error' ? snapshot : undefined
  const shortcutError = enabled && snapshot.data?.shortcutError
  const shortcutMessage = shortcutError
    ? shortcutError === 'shortcut_discovery_failed'
      ? t('workbench.workspace_openers_shortcut_discovery_failed')
      : t('workbench.workspace_openers_load_failed')
    : undefined
  return {
    status: snapshot.status,
    settled: snapshot.settled,
    data: snapshot.data?.openers,
    failure,
    shortcutMessage,
    errorMessage: failure ? workspaceOpenersLoadErrorMessage(failure.error, t) : shortcutMessage,
    refresh,
  }
}
