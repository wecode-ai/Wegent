import { useContext, useMemo } from 'react'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { useTranslation } from '@/hooks/useTranslation'
import { INTERACTIONS_PATH, PendingQueueContext } from './RuntimeInteractionsContext'
import { openRuntimeInteractionsTab } from './runtimeInteractionsNavigation'

export function usePendingSummary() {
  return useContext(PendingQueueContext)
}

/** The sidebar starts a queue session. One-off notification links retain their own destination. */
export function useOpenPendingQueue() {
  const tabs = useWorkspaceTabs()
  const { t } = useTranslation('common')
  return (id?: string) => {
    const { activeTab } = tabs
    const route = new URL(activeTab.contentRoute, window.location.origin)
    const origin =
      route.pathname === INTERACTIONS_PATH ? route.searchParams.get('returnTo') : activeTab.id
    const params = new URLSearchParams()
    if (origin) params.set('returnTo', origin)
    if (id) params.set('interaction', id)
    openRuntimeInteractionsTab(tabs, t('interactions.title'), `${INTERACTIONS_PATH}?${params}`)
  }
}

export function usePendingReturn(active: boolean, backdropId?: string) {
  const tabs = useWorkspaceTabs()
  const { t } = useTranslation('common')
  const route = tabs.activeTab.contentRoute
  const originId = useMemo(
    () => (active ? new URLSearchParams(route.split('?')[1]).get('returnTo') : null),
    [active, route]
  )
  const returnTab = useMemo(
    () =>
      tabs.tabs.find(tab => tab.id === (backdropId ?? originId) && tab.id !== tabs.activeTabId) ??
      tabs.tabs.find(tab => tab.id !== tabs.activeTabId),
    [backdropId, originId, tabs.tabs, tabs.activeTabId]
  )
  const returnName =
    returnTab?.contentRoute.split('?')[0] === '/stand-in'
      ? t('interactions.sources.stand_in')
      : returnTab?.title
  const returnToWork = useStableEvent(() => {
    if (active && returnTab) tabs.selectTab(returnTab.id)
  })
  return { originId, returnName, returnToWork, focusedWindow: tabs.focusedWindow }
}
