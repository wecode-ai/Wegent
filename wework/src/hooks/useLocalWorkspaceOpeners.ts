import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import type { TFunction } from 'i18next'
import { useSyncExternalStore } from 'react'
import { listLocalWorkspaceOpeners } from '@/lib/local-terminal'
import { operationErrorReason } from '@/lib/operation-error'
import { workspaceOpenersLoadErrorMessage } from '@/lib/workspace-opener-errors'

const refreshIntervalMs = 30_000
let refreshWindowsShortcutsForNextLoad = false
const resource = createAsyncResource(
  'local-workspace-openers',
  async () => {
    const refreshWindowsShortcuts = refreshWindowsShortcutsForNextLoad
    refreshWindowsShortcutsForNextLoad = false
    const openers = await listLocalWorkspaceOpeners(refreshWindowsShortcuts)
    return {
      openers,
      checkedAt: Date.now(),
      shortcutError: openers.find(opener => opener.shortcutError)?.shortcutError,
    }
  },
  {
    failure: error => {
      console.warn(
        '[WorkspaceOpeners] App discovery failed',
        operationErrorReason(error) ?? 'unknown'
      )
    },
  }
)
let lastFocusRefreshAt = 0

function subscribeAndRefresh(listener: () => void) {
  const unsubscribe = resource.subscribe(listener)
  if (resource.getSnapshot().status !== 'loading') void resource.reload()
  return unsubscribe
}

// Switching tasks remounts the toolbar, but the installed apps belong to the device.
function subscribeForDisplay(listener: () => void) {
  const { data } = resource.getSnapshot()
  return data && !data.shortcutError && Date.now() - data.checkedAt < refreshIntervalMs
    ? resource.subscribe(listener)
    : subscribeAndRefresh(listener)
}

export function useLocalWorkspaceOpeners(
  enabled: boolean,
  t: TFunction,
  intent: 'display' | 'refresh' = 'display'
) {
  const refresh = () => {
    refreshWindowsShortcutsForNextLoad = true
    return resource.reload()
  }
  useWindowEvent('focus', () => {
    if (!enabled || Date.now() - lastFocusRefreshAt < refreshIntervalMs) return
    lastFocusRefreshAt = Date.now()
    void refresh()
  })
  const subscribe = intent === 'refresh' ? subscribeAndRefresh : subscribeForDisplay
  const snapshot = useSyncExternalStore(
    enabled ? subscribe : subscribeIdleResource,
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
