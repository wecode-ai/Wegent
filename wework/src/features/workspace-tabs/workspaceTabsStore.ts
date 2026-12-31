import type { WorkspaceTab } from './workspaceTabs'
import { projectMountedTabs, workspaceTabForId } from './workspaceDisplayTabs'
import { harnessAppInstallationIdFromPath } from '../../../electron/src/shared/smart-app-route'
import { observeHarnessAppTabs } from '@/features/harness-apps/synchronizeHarnessAppTabs'

interface TabAction {
  type: string
  tabId?: string
  closingIds?: ReadonlySet<string>
}

// A close already identifies every removed tab. Resolve only those routes
// against the previous snapshot, including when the selected tab also changes.
function closedAppTabs(tabs: WorkspaceTab[], action?: TabAction) {
  const closing =
    action?.type === 'closeTabs'
      ? action.closingIds
      : (action?.type === 'close' || action?.type === 'detach') && action.tabId
        ? [action.tabId]
        : undefined
  if (!closing) return
  const apps = new Map<string, string[]>()
  for (const tabId of closing) {
    const route = workspaceTabForId(tabs, tabId)?.contentRoute
    if (!route?.startsWith('/app/harness-')) continue
    const id = harnessAppInstallationIdFromPath(route.split(/[?#]/, 1)[0])
    if (!id) continue
    const ids = apps.get(id)
    if (ids) ids.push(tabId)
    else apps.set(id, [tabId])
  }
  return apps
}

/** A provider session owns its window's tab transitions independently of React visibility. */
export function createWorkspaceTabsStore<
  State extends { tabs: WorkspaceTab[]; activeTabId: string },
  Action extends TabAction,
>(
  initialState: State,
  reducer: (state: State, action: Action) => State,
  onChange?: (state: State, previous: State) => void
) {
  let state = initialState
  let mounted = projectMountedTabs(state.tabs, state.activeTabId)
  let apps: ReturnType<typeof observeHarnessAppTabs>
  const listeners = new Set<() => void>()
  const replaceState = (next: State, action?: Action) => {
    const previous = state
    if (next === previous) return
    state = next
    const firstVisit = !mounted.surfaces.ids.has(next.activeTabId)
    const changed = previous.tabs !== next.tabs
    if (changed) mounted = projectMountedTabs(next.tabs, next.activeTabId, mounted)
    else if (firstVisit) {
      // The app index and native surfaces have not changed. Keep earlier
      // React snapshots immutable while adding only the newly visited tab.
      mounted.surfaces = {
        ...mounted.surfaces,
        ids: new Set(mounted.surfaces.ids).add(next.activeTabId),
      }
    }
    if (changed || firstVisit || action?.type === 'receive') {
      apps?.update(
        mounted.apps,
        workspaceTabForId(next.tabs, next.activeTabId),
        action?.type === 'receive' ? 'receive' : firstVisit ? 'visit' : undefined,
        closedAppTabs(previous.tabs, action)
      )
    }
    onChange?.(next, previous)
    listeners.forEach(listener => listener())
  }
  return {
    activate(onStopped?: (id: string) => void) {
      if (apps) return
      apps = observeHarnessAppTabs(onStopped)
      apps?.update(mounted.apps, workspaceTabForId(state.tabs, state.activeTabId))
    },
    deactivate() {
      apps?.dispose()
      apps = undefined
    },
    getSnapshot: () => state,
    getMountedTabs: () => mounted.surfaces,
    // Stopped pins show their Start surface until one canvas resumes. Do
    // not let that shared restart silently subscribe the hidden pins again.
    releaseStoppedSiblings(installationId: string) {
      const app = mounted.apps.get(installationId)
      if (!apps || !app?.tabIds.has(state.activeTabId)) return
      app.mountedTabId = state.activeTabId
      const { ids, nativeWorkbenchKinds } = mounted.surfaces
      let next: Set<string> | undefined
      for (const id of app.tabIds) {
        if (id === state.activeTabId || !ids.has(id) || nativeWorkbenchKinds.has(id)) continue
        next ??= new Set(ids)
        next.delete(id)
      }
      if (!next) return
      mounted.surfaces = { ids: next, nativeWorkbenchKinds }
      onChange?.(state, state)
    },
    isObserved: () => listeners.size > 0,
    replaceState,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispatch: (action: Action) => replaceState(reducer(state, action), action),
  }
}
