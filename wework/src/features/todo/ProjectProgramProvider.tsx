import { useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { ProgramAccount } from './programAccount'

// One subscription owns local collection across tabs. Token refresh keeps the account alive.
function programSession(enabled: boolean, account?: AbortSignal) {
  let current: AbortController | undefined
  return {
    snapshot: () => current?.signal,
    subscribe(notify: () => void) {
      if (!enabled || account?.aborted) return () => {}
      const lifetime = new AbortController()
      current = lifetime
      function stop() {
        current = undefined
        lifetime.abort()
      }
      function signedOut() {
        stop()
        notify()
      }
      account?.addEventListener('abort', signedOut, { once: true })
      return () => {
        account?.removeEventListener('abort', signedOut)
        stop()
      }
    },
  }
}

export function ProjectProgramProvider({ children }: { children: ReactNode }) {
  const account = useContext(CloudConnectionContext)?.accountSession?.signal
  const enabled = useAppPreferencesState()?.preferences.experimentalFeaturesEnabled === true
  const session = useMemo(() => programSession(enabled, account), [enabled, account])
  const signal = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot)
  return <ProgramAccount.Provider value={signal}>{children}</ProgramAccount.Provider>
}
