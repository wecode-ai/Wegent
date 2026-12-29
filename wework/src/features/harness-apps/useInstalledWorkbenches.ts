import { useState, useSyncExternalStore } from 'react'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { harnessAppsApi } from '@/api/local/harnessApps'

// Only subscribe for the lifetime of a picker. Reopening gets any changes made in other windows.
export function useInstalledWorkbenches(open = true) {
  const [resource] = useState(() =>
    createAsyncResource('installed-workbenches', harnessAppsApi.listSummaries, {
      refreshOnSubscribe: true,
      failure: error => console.warn('[Wework] failed to load installed workbenches', error),
    })
  )
  const { data, status } = useSyncExternalStore(
    open ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot
  )
  return { data: open && status === 'ready' ? data : undefined, status, reload: resource.reload }
}
