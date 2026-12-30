import { useMemo, useSyncExternalStore } from 'react'

interface SidebarPreferences {
  projectsExpanded: boolean
  chatsExpanded: boolean
  priorityShowPinned: boolean
  groupProjectsByDevice: boolean
  groupTasksByDevice: boolean
  expandedProjectIds: Set<number>
}

type Change<T> = T | ((current: T) => T)

export function getDesktopSidebarStorageScope(userId?: number): string {
  return userId ? String(userId) : 'anonymous'
}

type StoredField = keyof SidebarPreferences | 'showOfflineDeviceItems'

function storageKey(scope: string, field: StoredField) {
  return `wework.desktop.sidebar.${field}.${scope}`
}

function readBoolean(scope: string, field: StoredField, fallback: boolean) {
  try {
    const value = window.localStorage.getItem(storageKey(scope, field))
    return value === null ? fallback : value === 'true'
  } catch {
    return fallback
  }
}

// All four views need the same device visibility, even when the task list is unmounted.
const offlineVisibilityListeners = new Set<(scope: string, visible: boolean) => void>()

function createOfflineDeviceVisibility(scope: string) {
  const key = storageKey(scope, 'showOfflineDeviceItems')
  const read = () => readBoolean(scope, 'showOfflineDeviceItems', true)
  let visible = read()
  return {
    getSnapshot: () => visible,
    subscribe(listener: () => void) {
      const sync = (account: string, value: boolean) => {
        if (account !== scope || visible === value) return
        visible = value
        listener()
      }
      const storage = (event: StorageEvent) => {
        if (event.key === key || event.key === null) sync(scope, read())
      }
      offlineVisibilityListeners.add(sync)
      window.addEventListener('storage', storage)
      visible = read()
      return () => {
        offlineVisibilityListeners.delete(sync)
        window.removeEventListener('storage', storage)
      }
    },
    setVisible(update: Change<boolean>) {
      const value = typeof update === 'function' ? update(visible) : update
      try {
        window.localStorage.setItem(key, String(value))
      } catch {
        // Keep the active sidebars in sync when storage is unavailable.
      }
      for (const notify of offlineVisibilityListeners) notify(scope, value)
    },
  }
}

export function useOfflineDeviceItems(scope: string) {
  const source = useMemo(() => createOfflineDeviceVisibility(scope), [scope])
  const visible = useSyncExternalStore(source.subscribe, source.getSnapshot)
  return { showOfflineDeviceItems: visible, setShowOfflineDeviceItems: source.setVisible }
}

function readExpandedProjects(scope: string): Set<number> {
  try {
    const value = window.localStorage.getItem(storageKey(scope, 'expandedProjectIds'))
    if (!value) return new Set()
    const parsed = JSON.parse(value)
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is number => Number.isInteger(item) && item > 0))
      : new Set()
  } catch {
    return new Set()
  }
}

/** The account's actual sidebar choices are persisted by the commands that change them. */
export function createDesktopSidebarPreferences(scope: string) {
  let snapshot: SidebarPreferences = {
    projectsExpanded: readBoolean(scope, 'projectsExpanded', true),
    chatsExpanded: readBoolean(scope, 'chatsExpanded', true),
    priorityShowPinned: readBoolean(scope, 'priorityShowPinned', false),
    groupProjectsByDevice: readBoolean(scope, 'groupProjectsByDevice', true),
    groupTasksByDevice: readBoolean(scope, 'groupTasksByDevice', true),
    expandedProjectIds: readExpandedProjects(scope),
  }
  const listeners = new Set<() => void>()
  const selectionListeners = new Set<() => void>()
  let selection: { projectId: number | null; key: string | null } = { projectId: null, key: null }
  let lastExpandedKey: string | null = null
  const change = <K extends keyof SidebarPreferences>(
    field: K,
    update: Change<SidebarPreferences[K]>
  ) => {
    const value = typeof update === 'function' ? update(snapshot[field]) : update
    if (Object.is(value, snapshot[field])) return
    snapshot = { ...snapshot, [field]: value }
    try {
      window.localStorage.setItem(
        storageKey(scope, field),
        value instanceof Set ? JSON.stringify([...value].sort((a, b) => a - b)) : String(value)
      )
    } catch {
      // Storage failure does not prevent changing the in-memory sidebar.
    }
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => snapshot,
    getSelectionSnapshot: () => selection,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    subscribeSelection(
      listener: () => void,
      projectId: number | null,
      key: string | null,
      pinned: { taskPinned: boolean; projectPinned: boolean }
    ) {
      selectionListeners.add(listener)
      if (selection.projectId !== projectId || selection.key !== key) {
        selection = { projectId, key }
        if (projectId !== null && key && key !== lastExpandedKey) {
          lastExpandedKey = key
          if (!pinned.taskPinned) {
            if (!pinned.projectPinned) change('projectsExpanded', true)
            change('expandedProjectIds', current =>
              current.has(projectId) ? current : new Set([...current, projectId])
            )
          }
        }
        for (const observer of selectionListeners) observer()
      }
      return () => {
        selectionListeners.delete(listener)
      }
    },
    setProjectsExpanded: (value: Change<boolean>) => change('projectsExpanded', value),
    setChatsExpanded: (value: Change<boolean>) => change('chatsExpanded', value),
    setPriorityShowPinned: (value: Change<boolean>) => change('priorityShowPinned', value),
    setGroupProjectsByDevice: (value: Change<boolean>) => change('groupProjectsByDevice', value),
    setGroupTasksByDevice: (value: Change<boolean>) => change('groupTasksByDevice', value),
    setExpandedProjectIds: (value: Change<Set<number>>) => change('expandedProjectIds', value),
  }
}
