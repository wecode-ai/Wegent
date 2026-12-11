import { PlatformTaskConnection } from '@wegent/collaboration/platform-task-continuation'
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import { DESKTOP_E2E_CLOUD_SESSION_CHANGED_EVENT } from '@/e2e/runtime-config'
import { useTranslation } from '@/hooks/useTranslation'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { CloudConnectionContext } from './CloudConnectionContext'
import { createCloudConnectionSession } from './cloudConnectionSession'

export function CloudConnectionProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation('common')
  const loadStatus = useAppPreferencesState()?.loadStatus
  const [source] = useState(() => createCloudConnectionSession(t))
  const subscribe = useCallback(
    (notify: () => void) => source.subscribe(notify, t, loadStatus),
    [source, t, loadStatus]
  )
  const value = useSyncExternalStore(subscribe, source.getSnapshot, source.getSnapshot)
  const userId = value.user?.id
  const platformConnection = useMemo(
    () =>
      value.isConnected && userId !== undefined && value.apiBaseUrl
        ? { apiBaseUrl: value.apiBaseUrl, userId }
        : null,
    [value.isConnected, value.apiBaseUrl, userId]
  )
  useWindowEvent('online', source.resume)
  useDOMEvent('window', DESKTOP_E2E_CLOUD_SESSION_CHANGED_EVENT, source.restoreSelectedSession, {
    enabled: import.meta.env.VITE_WEWORK_E2E === 'true',
  })
  return (
    <CloudConnectionContext.Provider value={value}>
      <PlatformTaskConnection.Provider value={platformConnection}>
        {children}
      </PlatformTaskConnection.Provider>
    </CloudConnectionContext.Provider>
  )
}
