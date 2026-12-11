import { createContext, useContext, useSyncExternalStore } from 'react'
import type { WeworkNotificationCategory } from '@/api/notifications'

export type NotificationCenterView =
  | 'closed'
  | 'categories'
  | 'settings'
  | 'tasks'
  | WeworkNotificationCategory

export function createNotificationCenterViewStore(
  accountKey: string,
  initialView: NotificationCenterView = 'closed'
) {
  let view = initialView
  const listeners = new Set<() => void>()
  return {
    accountKey,
    getSnapshot: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    changeView(next: NotificationCenterView) {
      if (view === next) return
      view = next
      listeners.forEach(listener => listener())
    },
  }
}

export const NotificationCenterViewContext = createContext<ReturnType<
  typeof createNotificationCenterViewStore
> | null>(null)

export function useNotificationCenterView() {
  const store = useContext(NotificationCenterViewContext)
  if (!store) throw new Error('NotificationCenter requires NotificationCenterViewProvider')
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return { accountKey: store.accountKey, view, changeView: store.changeView }
}
