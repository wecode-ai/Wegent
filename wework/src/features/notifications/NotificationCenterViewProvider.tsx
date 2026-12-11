import { useContext, useState, type ReactNode } from 'react'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import {
  createNotificationCenterViewStore,
  NotificationCenterViewContext,
} from './notificationCenterViewContext'

/** Keep only the window's notification view above the account-owned workbench subtree. */
export function NotificationCenterViewProvider({
  children,
  localUserId,
}: {
  children: ReactNode
  localUserId: number | null
}) {
  const connection = useContext(CloudConnectionContext)
  const accountKey = `${connection?.apiBaseUrl ?? ''}:${connection?.user?.id ?? ''}`
  const [owner, setOwner] = useState(() => ({
    localUserId,
    store: createNotificationCenterViewStore(accountKey),
  }))
  if (owner.store.accountKey !== accountKey || owner.localUserId !== localUserId) {
    // A recovered profile can change the workbench owner after the user opened the bell.
    // Retain its view, but close whenever a known account or the local user changes.
    const view =
      owner.store.accountKey === ':' && owner.localUserId === localUserId
        ? owner.store.getSnapshot()
        : 'closed'
    setOwner({ localUserId, store: createNotificationCenterViewStore(accountKey, view) })
  }
  return (
    <NotificationCenterViewContext.Provider value={owner.store}>
      {children}
    </NotificationCenterViewContext.Provider>
  )
}
