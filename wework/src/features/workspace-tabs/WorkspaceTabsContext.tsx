import { WorkspaceMenus } from './WorkspaceTabContextMenu'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import {
  resumeHarnessAppTab,
  stopHarnessAppTabs,
} from '@/features/harness-apps/harnessAppLaunchState'
import { useUnifiedWorkspace } from './useUnifiedWorkspace'
import { workspaceDisplayTabs, workspaceTabForId } from './workspaceDisplayTabs'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import {
  navigateTo,
  parseRuntimeTaskRoute,
  replaceTo,
  WORKSPACE_NAVIGATION_EVENT,
  type WorkspaceNavigationDetail,
} from '@/lib/navigation'
import {
  createWorkspaceTab,
  dispatchWorkspaceTabsClosed,
  workspaceTabParams,
  workspaceTabRoute,
  type WorkspaceTab,
  type WorkspaceTabKind,
} from './workspaceTabs'
import {
  WorkspaceTabActivityContext,
  WorkspaceTabsContext,
  WorkspaceTabsReaderContext,
  WorkspaceTabsSessionContext,
  type WorkspaceTabsContextValue,
} from './workspaceTabsContextValue'
import {
  createWorkspaceTabsSession,
  validTab,
  type WorkspaceTabsProviderProps,
} from './workspaceTabsSession'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { WORKSPACE_TAB_RETURN_PREFIX } from './workspaceWindow'
import { getAppPreferences } from '@/desktop/appPreferences'
import { fixedWorkspaceTabPreference, saveFixedWorkspaceTabs } from './fixedWorkspaceTabs'
import { findRuntimeTaskTab, navigateWorkspaceTab } from './workspaceNavigation'
import { acceptWorkspaceTabTransfer } from './workspaceTabTransfer'
import { namedWorkspaceTab } from './workspaceTabTitles'

export function WorkspaceTabsProvider(props: WorkspaceTabsProviderProps) {
  return <WorkspaceTabsSession key={props.storageScope} {...props} />
}

function WorkspaceTabsSession({ children, ...options }: WorkspaceTabsProviderProps) {
  const { labels } = options
  const [store] = useState(() => createWorkspaceTabsSession(options))
  const dispatch = store.dispatch
  const unified = useUnifiedWorkspace()
  const closeTabs = useCallback(
    (matches: (tab: WorkspaceTab) => boolean, selectId?: string) => {
      if (!store.isObserved()) return
      const { tabs, activeTabId, lastMainTabId } = store.getSnapshot()
      const selected = workspaceTabForId(tabs, selectId ?? activeTabId)
      if (!selected) return
      const closingIds = new Set<string>()
      for (const tab of tabs) {
        if (!tab.fixed && matches(tab)) closingIds.add(tab.id)
      }
      if (!closingIds.size && selected.id === activeTabId) return
      let activeTab = selected
      if (closingIds.has(selected.id)) {
        const visible = unified ? workspaceDisplayTabs(tabs, activeTabId, lastMainTabId).tabs : tabs
        const index = visible.indexOf(selected)
        const retained = (tab: WorkspaceTab) => !closingIds.has(tab.id)
        activeTab =
          visible.find((tab, position) => position > index && retained(tab)) ??
          visible.findLast(retained) ??
          tabs.find(retained) ??
          createWorkspaceTab('task', labels)
      }
      flushSync(() => dispatch({ type: 'closeTabs', activeTab, closingIds }))
      dispatchWorkspaceTabsClosed([...closingIds])
      if (activeTab.id !== activeTabId) navigateTo(workspaceTabRoute(activeTab))
    },
    [dispatch, labels, store, unified]
  )
  const onStopped = useStableEvent((id: string) =>
    stopHarnessAppTabs(id, closeTabs, () => store.releaseStoppedSiblings(id))
  )
  const observation = useMemo(
    () =>
      store.observe(
        {
          pathname: options.pathname,
          search: options.search,
          storageScope: options.storageScope,
          labels: options.labels,
          fixedTabs: options.fixedTabs,
          startupTabId: options.startupTabId,
          startupTabKind: options.startupTabKind,
          restoreSessionTabs: options.restoreSessionTabs,
        },
        onStopped
      ),
    [
      store,
      onStopped,
      options.pathname,
      options.search,
      options.storageScope,
      options.labels,
      options.fixedTabs,
      options.startupTabId,
      options.startupTabKind,
      options.restoreSessionTabs,
    ]
  )
  const state = useSyncExternalStore(
    observation.subscribe,
    observation.getSnapshot,
    observation.getSnapshot
  )
  const expandWindow = useCallback(() => dispatch({ type: 'expandWindow' }), [dispatch])
  const activeTab = workspaceTabForId(state.tabs, state.activeTabId) ?? state.tabs[0]

  useDOMEvent<StorageEvent>(
    'window',
    'storage',
    event => {
      if (!event.key?.startsWith(WORKSPACE_TAB_RETURN_PREFIX) || !event.newValue) return
      let tab: unknown
      try {
        tab = JSON.parse(event.newValue)
      } catch {
        return
      }
      if (!validTab(tab)) return
      const key = event.key
      const receivedTab = tab
      void (async () => {
        if (receivedTab.fixed) {
          const preferences = await getAppPreferences()
          if (!store.isObserved()) return
          await saveFixedWorkspaceTabs(
            preferences.fixedWorkspaceTabs.map(preference =>
              preference.id === receivedTab.id
                ? fixedWorkspaceTabPreference(receivedTab, preference)
                : preference
            ),
            preferences.startupWorkspaceTabId
          )
        }
        // An expired request must not move a tab whose source is still open.
        if (!store.isObserved() || !localStorage.getItem(key)) return
        flushSync(() => {
          dispatch({ type: 'receive', tab: receivedTab })
        })
        navigateTo(workspaceTabRoute(receivedTab))
        // Preference synchronization may have mounted this tab before its return.
        // Commit its received drafts before acknowledging the source window.
        flushSync(() => acceptWorkspaceTabTransfer(receivedTab.id))
        localStorage.removeItem(key)
      })().catch(error => {
        console.error('Failed to accept returned workspace tab', error)
        if (store.isObserved() && localStorage.getItem(key)) {
          localStorage.setItem(key, JSON.stringify({ error: String(error) }))
        }
      })
    },
    { enabled: isElectronRuntime() && getDesktopWindowLabel() === 'main' }
  )

  const isWorkspaceTabActive = useCallback(
    (tabId: string) => store.getSnapshot().activeTabId === tabId,
    [store]
  )

  const selectTab = useCallback(
    (tabId: string, updates?: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>) => {
      const tab = workspaceTabForId(state.tabs, tabId)
      if (!tab) return
      const updated = { ...namedWorkspaceTab(tab), ...updates }
      flushSync(() => {
        dispatch({ type: 'select', tabId, updates })
        resumeHarnessAppTab(updated.contentRoute)
        navigateTo(workspaceTabRoute(updated))
      })
    },
    [dispatch, state.tabs]
  )

  const openTab = useCallback(
    (kind: WorkspaceTabKind, overrides: Partial<WorkspaceTab> = {}) => {
      const tab = createWorkspaceTab(kind, labels, overrides)
      flushSync(() => {
        dispatch({ type: 'open', tab })
        resumeHarnessAppTab(tab.contentRoute)
        navigateTo(workspaceTabRoute(tab))
      })
      return tab
    },
    [dispatch, labels]
  )

  useDOMEvent<CustomEvent<WorkspaceNavigationDetail>>(
    'window',
    WORKSPACE_NAVIGATION_EVENT,
    event => {
      const { kind, contentRoute } = (event as CustomEvent<WorkspaceNavigationDetail>).detail
      const snapshot = store.getSnapshot()
      const activeTab = workspaceTabForId(snapshot.tabs, snapshot.activeTabId)
      const [path, search] = contentRoute.split('?')
      const target = parseRuntimeTaskRoute(path, search)
      const matching = target ? findRuntimeTaskTab(store.getSnapshot().tabs, target) : null
      const isTaskSurface = (value: WorkspaceTabKind) => value === 'task' || value === 'auxiliary'
      if (
        activeTab &&
        (!matching || matching.id === activeTab.id) &&
        (activeTab.kind === kind || (isTaskSurface(activeTab.kind) && isTaskSurface(kind)))
      ) {
        return
      }
      event.preventDefault()
      navigateWorkspaceTab({ ...store.getSnapshot(), selectTab, openTab }, kind, contentRoute)
    }
  )

  const backdrop =
    unified && !state.focused && state.previousTabId
      ? workspaceTabForId(state.tabs, state.previousTabId)
      : undefined
  const contentId = backdrop?.id ?? activeTab.id
  const display = useMemo(
    () => (unified ? workspaceDisplayTabs(state.tabs, contentId, state.lastMainTabId) : undefined),
    [unified, state.tabs, contentId, state.lastMainTabId]
  )
  const removeTab = useCallback(
    (type: 'close' | 'detach', tabId: string) => {
      const current = store.getSnapshot()
      const closingTab = workspaceTabForId(current.tabs, tabId)
      if (!closingTab || (type === 'close' && closingTab.fixed)) return
      const fallback = createWorkspaceTab('task', labels)
      let neighborId: string | undefined
      if (unified && current.activeTabId === tabId) {
        const visible = workspaceDisplayTabs(
          current.tabs,
          current.activeTabId,
          current.lastMainTabId
        )
        const index = visible.positions.get(tabId)
        if (index !== undefined)
          neighborId = (visible.tabs[index + 1] ?? visible.tabs[index - 1])?.id
      }
      flushSync(() => dispatch({ type, tabId, fallback, neighborId }))
      dispatchWorkspaceTabsClosed([tabId])
      const next = store.getSnapshot()
      const nextActive = workspaceTabForId(next.tabs, next.activeTabId) ?? next.tabs[0]
      navigateTo(workspaceTabRoute(nextActive))
    },
    [dispatch, labels, store, unified]
  )
  const closeTab = useCallback((tabId: string) => removeTab('close', tabId), [removeTab])
  const detachTab = useCallback((tabId: string) => removeTab('detach', tabId), [removeTab])

  const closeOtherTabs = useCallback(
    (tabId: string) => closeTabs(tab => tab.id !== tabId, tabId),
    [closeTabs]
  )

  const moveTab = useCallback(
    (sourceId: string, targetId: string) => {
      dispatch({ type: 'move', sourceId, targetId })
    },
    [dispatch]
  )

  const restoreClosedTab = useCallback(() => {
    const { closedTabs, tabs } = store.getSnapshot()
    const tab = closedTabs[0]
    if (!tab) return
    const restored = workspaceTabForId(tabs, tab.id)
      ? { ...namedWorkspaceTab(tab), id: `${tab.kind}-${crypto.randomUUID()}` }
      : tab
    flushSync(() => {
      dispatch({ type: 'restoreClosed', restored, originalTabId: tab.id })
      resumeHarnessAppTab(restored.contentRoute)
      navigateTo(workspaceTabRoute(restored))
    })
  }, [dispatch, store])

  const updateTab = useCallback(
    (tabId: string, updates: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>) => {
      const current = store.getSnapshot()
      const currentTab = workspaceTabForId(current.tabs, tabId)
      if (!currentTab) return
      if (
        currentTab.contentRoute.startsWith('/app/harness-') &&
        updates.title !== undefined &&
        updates.contentRoute === undefined
      ) {
        if (namedWorkspaceTab(currentTab).title === updates.title) return
        store.renameTab(currentTab, updates.title)
        if (tabId !== current.activeTabId) return
        // Keep the active history entry current without broadcasting navigation
        // or replacing the settings route temporarily covering this tab.
        const url = new URL(window.location.href)
        if (url.searchParams.get(workspaceTabParams.id) === tabId) {
          url.searchParams.set(workspaceTabParams.title, updates.title)
          window.history.replaceState(window.history.state, '', url)
        }
        return
      }
      const updated = { ...namedWorkspaceTab(currentTab), ...updates }
      flushSync(() => dispatch({ type: 'update', tabId, updates }))
      if (tabId === current.activeTabId) replaceTo(workspaceTabRoute(updated))
    },
    [dispatch, store]
  )
  const updateActiveTab = useCallback(
    (updates: Partial<Pick<WorkspaceTab, 'title' | 'contentRoute'>>) =>
      updateTab(state.activeTabId, updates),
    [state.activeTabId, updateTab]
  )

  const value = useMemo<WorkspaceTabsContextValue>(
    () => ({
      ...state,
      backdrop,
      display,
      activeTabId: activeTab.id,
      activeTab,
      focusedWindow: state.focused ? { tab: activeTab, expand: expandWindow } : undefined,
      openTab,
      selectTab,
      closeTab,
      closeTabs,
      detachTab,
      closeOtherTabs,
      restoreClosedTab,
      moveTab,
      updateTab,
      updateActiveTab,
    }),
    [
      activeTab,
      backdrop,
      closeOtherTabs,
      closeTab,
      closeTabs,
      detachTab,
      display,
      expandWindow,
      moveTab,
      openTab,
      restoreClosedTab,
      selectTab,
      state,
      updateTab,
      updateActiveTab,
    ]
  )

  const readTabs = useStableEvent(() => value)
  return (
    <WorkspaceTabActivityContext.Provider value={isWorkspaceTabActive}>
      <WorkspaceTabsSessionContext.Provider value={store}>
        <WorkspaceTabsReaderContext.Provider value={readTabs}>
          <WorkspaceTabsContext.Provider value={value}>
            <WorkspaceMenus>{children}</WorkspaceMenus>
          </WorkspaceTabsContext.Provider>
        </WorkspaceTabsReaderContext.Provider>
      </WorkspaceTabsSessionContext.Provider>
    </WorkspaceTabActivityContext.Provider>
  )
}
