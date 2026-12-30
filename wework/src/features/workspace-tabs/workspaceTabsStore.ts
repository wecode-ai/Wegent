import type { WorkspaceTab } from './workspaceTabs'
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
  let apps: ReturnType<typeof observeHarnessAppTabs>
  const listeners = new Set<() => void>()
  const replaceState = (next: State, received = false) => {
    const previous = state
    if (next === previous) return
    state = next
    if (received || previous.tabs !== next.tabs || previous.activeTabId !== next.activeTabId)
      apps?.update(next.tabs, next.activeTabId, received)
    onChange?.(next, previous)
    listeners.forEach(listener => listener())
  }
  return {
    activate(onStopped?: (id: string) => void) {
      if (apps) return
      apps = observeHarnessAppTabs(onStopped)
      apps?.update(state.tabs, state.activeTabId)
    },
    deactivate() {
      apps?.dispose()
      apps = undefined
    },
    getSnapshot: () => state,
    isObserved: () => listeners.size > 0,
    replaceState,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispatch: (action: Action) => replaceState(reducer(state, action), action.type === 'receive'),
  }
}
