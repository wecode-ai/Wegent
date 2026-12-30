import { useCallback, useSyncExternalStore } from 'react'
import type { WorkspaceTab } from './workspaceTabs'

// A title is local to this tab instance. It is never a structural change to
// the window's route index, tab order or set of running installations.
const renamed = new WeakMap<WorkspaceTab, WorkspaceTab>()
const observers = new WeakMap<WorkspaceTab, Set<() => void>>()

export function namedWorkspaceTab(tab: WorkspaceTab): WorkspaceTab {
  return renamed.get(tab) ?? tab
}

export function useNamedWorkspaceTab(tab: WorkspaceTab): WorkspaceTab {
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!tab.contentRoute.startsWith('/app/harness-')) return () => undefined
      const listeners = observers.get(tab) ?? new Set()
      observers.set(tab, listeners)
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
        if (!listeners.size) observers.delete(tab)
      }
    },
    [tab]
  )
  const read = () => namedWorkspaceTab(tab)
  return useSyncExternalStore(subscribe, read, read)
}

// A detached window can be refreshed before its next structural snapshot.
// Journal only changed titles, then fold them into that snapshot on save.
export function createWorkspaceTabTitles(scope: string) {
  const pending = new Set<string>()
  const keyFor = (tab: WorkspaceTab) =>
    'wework.tabTitle:' + JSON.stringify([scope, tab.id, tab.contentRoute, tab.title])
  return {
    restore(tab: WorkspaceTab) {
      if (!tab.contentRoute.startsWith('/app/harness-')) return tab
      const key = keyFor(tab)
      let title: string | null
      try {
        title = sessionStorage.getItem(key)
      } catch (error) {
        console.warn('Cannot restore the workspace tab title', error)
        return tab
      }
      if (!title) return tab
      pending.add(key)
      return { ...tab, title }
    },
    rename(tab: WorkspaceTab, title: string, persist: boolean) {
      if (namedWorkspaceTab(tab).title === title) return
      if (persist) {
        const key = keyFor(tab)
        try {
          sessionStorage.setItem(key, title)
          pending.add(key)
        } catch (error) {
          console.warn('Cannot persist the workspace tab title', error)
        }
      }
      if (title === tab.title) renamed.delete(tab)
      else renamed.set(tab, { ...tab, title })
      observers.get(tab)?.forEach(notify => notify())
    },
    saved() {
      for (const key of pending) sessionStorage.removeItem(key)
      pending.clear()
    },
  }
}
