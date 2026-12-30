import { useContext, useMemo } from 'react'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { workspaceTabForId } from '@/features/workspace-tabs/workspaceDisplayTabs'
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

export function usePendingReturn(active: boolean, previousTabId?: string) {
  const tabs = useWorkspaceTabs()
  const { t } = useTranslation('common')
  const route = tabs.activeTab.contentRoute
  const originId = useMemo(
    () => (active ? new URLSearchParams(route.split('?')[1]).get('returnTo') : null),
    [active, route]
  )
  const lookup = (id?: string | null) =>
    id && id !== tabs.activeTabId ? workspaceTabForId(tabs.tabs, id) : undefined
  const firstOther = tabs.tabs[0]?.id === tabs.activeTabId ? tabs.tabs[1] : tabs.tabs[0]
  const previous = lookup(previousTabId) ?? lookup(originId)
  const destination = previous ?? firstOther
  const returnName =
    destination?.contentRoute.split('?')[0] === '/stand-in'
      ? t('interactions.sources.stand_in')
      : destination?.title
  const returnToWork = useStableEvent(() => {
    if (active && destination) tabs.selectTab(destination.id)
  })
  return {
    originId,
    onComplete: previous ? returnToWork : undefined,
    returnName,
    returnToWork,
    focusedWindow: tabs.focusedWindow,
  }
}
