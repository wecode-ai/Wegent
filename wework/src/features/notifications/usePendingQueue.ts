import { useContext, useMemo } from 'react'
import {
  useWorkspaceTabs,
  type WorkspaceTabsContextValue,
} from '@/features/workspace-tabs/workspaceTabsContextValue'
import { workspaceTabForId } from '@/features/workspace-tabs/workspaceDisplayTabs'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { navigateTo } from '@/lib/navigation'
import { useTranslation } from '@/hooks/useTranslation'
import {
  INTERACTIONS_PATH,
  pendingDetailOrigin,
  PendingQueueContext,
} from './RuntimeInteractionsContext'
import { openRuntimeInteractionsTab } from './runtimeInteractionsNavigation'

export function usePendingSummary() {
  return useContext(PendingQueueContext)
}

function openPendingDetail(
  tabs: WorkspaceTabsContextValue,
  returnTo: string,
  interaction: string,
  title: string
) {
  const params = new URLSearchParams({ returnTo, interaction, detail: '1' })
  const contentRoute = INTERACTIONS_PATH + '?' + params
  if (pendingDetailOrigin(tabs.activeTab.contentRoute)) return navigateTo(contentRoute)
  tabs.openTab('auxiliary', { title, contentRoute })
}

/** The sidebar starts a queue session. One-off notification links retain their own destination. */
export function useOpenPendingQueue() {
  const tabs = useWorkspaceTabs()
  const { t } = useTranslation('common')
  return (id?: string) => {
    const { activeTab } = tabs
    const route = new URL(activeTab.contentRoute, window.location.origin)
    if (!id && pendingDetailOrigin(activeTab.contentRoute)) return
    const origin =
      route.pathname === INTERACTIONS_PATH ? route.searchParams.get('returnTo') : activeTab.id
    if (origin && id) return openPendingDetail(tabs, origin, id, t('interactions.title'))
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
  const params = useMemo(
    () => (active ? new URLSearchParams(route.split('?')[1]) : null),
    [active, route]
  )
  const originId = params?.get('returnTo') ?? null
  const lookup = (id?: string | null) =>
    id && id !== tabs.activeTabId ? workspaceTabForId(tabs.tabs, id) : undefined
  const firstOther = tabs.tabs[0]?.id === tabs.activeTabId ? tabs.tabs[1] : tabs.tabs[0]
  const previous = lookup(previousTabId) ?? lookup(originId)
  const destination = previous ?? firstOther
  const returnName =
    destination?.contentRoute.split('?')[0] === '/stand-in'
      ? t('interactions.sources.stand_in')
      : destination?.title
  const detail = Boolean(originId && params?.get('detail') === '1')
  const openDetail = useStableEvent((id: string) => {
    if (!active || !previous) return
    openPendingDetail(tabs, previous.id, id, t('interactions.title'))
  })
  const returnToWork = useStableEvent(() => {
    if (active && detail) return tabs.closeTab(tabs.activeTabId)
    if (active && destination) tabs.selectTab(destination.id)
  })
  return {
    originId,
    detail,
    openDetail,
    onComplete: previous || detail ? returnToWork : undefined,
    returnName,
    returnToWork,
    focusedWindow: tabs.focusedWindow,
  }
}
