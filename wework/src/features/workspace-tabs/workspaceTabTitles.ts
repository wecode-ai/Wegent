import { useCallback, useSyncExternalStore } from 'react'
import { workspaceTabForId } from './workspaceDisplayTabs'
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
  const prefix = 'wework.tabTitle:' + JSON.stringify(scope) + ':'
  const active = prefix + 'active'
  // A dense journal takes one read per edited tab, regardless of window size.
  const slots = new Map<string, number>()
  let count = 0
  return {
    restore(tabs: WorkspaceTab[]) {
      try {
        for (;;) {
          const raw = sessionStorage.getItem(prefix + count)
          if (raw === null) break
          const index = count++
          try {
            const edit: unknown = JSON.parse(raw)
            if (
              !edit ||
              typeof edit !== 'object' ||
              !('id' in edit) ||
              typeof edit.id !== 'string' ||
              !('contentRoute' in edit) ||
              !('title' in edit) ||
              typeof edit.title !== 'string' ||
              !edit.title.trim()
            )
              continue
            const tab = workspaceTabForId(tabs, edit.id)
            if (
              tab?.contentRoute.startsWith('/app/harness-') &&
              tab.contentRoute === edit.contentRoute
            ) {
              // The normalized snapshot has not been published yet.
              tab.title = edit.title
              slots.set(tab.id, index)
            }
          } catch (error) {
            console.warn('Cannot restore a workspace tab title', error)
          }
        }
        return sessionStorage.getItem(active)
      } catch (error) {
        console.warn('Cannot read the workspace tab journal', error)
        return null
      }
    },
    select(id: string) {
      try {
        sessionStorage.setItem(active, id)
      } catch (error) {
        console.warn('Cannot persist the selected workspace tab', error)
      }
    },
    rename(tab: WorkspaceTab, title: string, persist: boolean) {
      if (namedWorkspaceTab(tab).title === title) return
      if (persist) {
        const index = slots.get(tab.id) ?? count
        try {
          const { id, contentRoute } = tab
          sessionStorage.setItem(prefix + index, JSON.stringify({ id, contentRoute, title }))
          if (index === count) slots.set(id, count++)
        } catch (error) {
          console.warn('Cannot persist the workspace tab title', error)
        }
      }
      if (title === tab.title) renamed.delete(tab)
      else renamed.set(tab, { ...tab, title })
      observers.get(tab)?.forEach(notify => notify())
    },
    saved() {
      sessionStorage.removeItem(active)
      while (count > 0) {
        sessionStorage.removeItem(prefix + (count - 1))
        count--
      }
      slots.clear()
    },
  }
}
