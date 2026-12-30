import type { WorkspaceTab } from './workspaceTabs'
import { projectMountedTabs, workspaceTabForId } from './workspaceDisplayTabs'
import { observeHarnessAppTabs } from '@/features/harness-apps/synchronizeHarnessAppTabs'

/** A provider session owns its window's tab transitions independently of React visibility. */
export function createWorkspaceTabsStore<
  State extends { tabs: WorkspaceTab[]; activeTabId: string },
  Action extends { type: string },
>(
  initialState: State,
  reducer: (state: State, action: Action) => State,
  onChange?: (state: State, previous: State) => void
) {
  let state = initialState
  let mounted = projectMountedTabs(state.tabs, state.activeTabId)
  let apps: ReturnType<typeof observeHarnessAppTabs>
  const listeners = new Set<() => void>()
  const replaceState = (next: State, received = false) => {
    const previous = state
    if (next === previous) return
    state = next
    const firstVisit = !mounted.surfaces.ids.has(next.activeTabId)
    const changed = previous.tabs !== next.tabs || firstVisit
    if (changed) mounted = projectMountedTabs(next.tabs, next.activeTabId, mounted)
    if (changed || received) {
      apps?.update(
        mounted.apps,
        workspaceTabForId(next.tabs, next.activeTabId),
        received ? 'receive' : firstVisit ? 'visit' : undefined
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
    dispatch: (action: Action) => replaceState(reducer(state, action), action.type === 'receive'),
  }
}
