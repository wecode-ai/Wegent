import { useContext, useState, type ReactNode } from 'react'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import {
  createNotificationCenterViewStore,
  NotificationCenterViewContext,
} from './notificationCenterViewContext'

/** Keep the window's notification views above the account-owned workbench subtree. */
export function NotificationCenterViewProvider({
  children,
  localUserId,
}: {
  children: ReactNode
  localUserId: number | null
}) {
  const connection = useContext(CloudConnectionContext)
  const accountKey = `${connection?.apiBaseUrl ?? ''}:${connection?.user?.id ?? ''}`
  const restoring = Boolean(connection?.desktopRestorePending || connection?.status === 'restoring')
  const [owner, setOwner] = useState(() => ({
    localUserId,
    store: createNotificationCenterViewStore(accountKey, 'closed', restoring),
  }))
  if (
    owner.store.accountKey !== accountKey ||
    owner.localUserId !== localUserId ||
    owner.store.restoring !== restoring
  ) {
    const sameLocalUser = owner.localUserId === localUserId
    const sameAccount = owner.store.accountKey === accountKey
    const recovering = owner.store.accountKey === ':' || sameAccount
    // A recovered profile can change the workbench owner after the user opened the bell.
    // Retain its view, but close whenever a known account or the local user changes.
    const view = recovering && sameLocalUser ? owner.store.getSnapshot() : 'closed'
    const history =
      owner.store.restoring &&
      recovering &&
      sameLocalUser &&
      (restoring || connection?.isConnected) &&
      owner.store.getInteractionHistory()
    setOwner({
      localUserId,
      store: createNotificationCenterViewStore(accountKey, view, restoring, history),
    })
  }
  return (
    <NotificationCenterViewContext.Provider value={owner.store}>
      {children}
    </NotificationCenterViewContext.Provider>
  )
}
