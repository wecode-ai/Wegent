import { useSyncExternalStore } from 'react'
import { useContext } from 'react'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { recentRuntimeModelForAccount, type RecentRuntimeModelSource } from './remoteModelDefaults'

const empty = () => null
const subscribeEmpty = () => () => {}

export function useRecentRuntimeModel(source?: RecentRuntimeModelSource) {
  const account = useContext(CloudConnectionContext)?.user
  const resolved = source ?? recentRuntimeModelForAccount(account)
  const recent = useSyncExternalStore(
    resolved?.subscribe ?? subscribeEmpty,
    resolved?.getSnapshot ?? empty
  )
  return recent ?? account?.preferences?.wework_recent_non_codex_model ?? null
}
