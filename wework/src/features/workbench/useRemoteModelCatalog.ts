import { useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { runnerModelCatalog } from '@wegent/collaboration'
import type { UnifiedModel } from '@/types/api'
import type { WorkbenchServices } from './workbenchServices'

type RunnerCatalogApi = Pick<NonNullable<WorkbenchServices['standInApi']>, 'catalog'>
type CatalogResource = ReturnType<typeof createRemoteModelCatalog>
const catalogs = new WeakMap<RunnerCatalogApi, Map<string, CatalogResource>>()

export async function readTargetNativeModels(api: RunnerCatalogApi, deviceId: string) {
  const { models } = await api.catalog(deviceId)
  return (['codex', 'claude_code'] as const).flatMap(runtime =>
    runnerModelCatalog(models, [], runtime).map(entry => entry.model)
  )
}

function createRemoteModelCatalog(api: RunnerCatalogApi, deviceId: string) {
  const resource = createAsyncResource(deviceId, () => readTargetNativeModels(api, deviceId), {
    refreshOnSubscribe: true,
  })
  return {
    ...resource,
    waitForModels() {
      const initial = resource.getSnapshot()
      if (initial.settled) return Promise.resolve(initial.data)
      return new Promise<UnifiedModel[] | undefined>(resolve => {
        const unsubscribe = resource.subscribe(() => {
          const current = resource.getSnapshot()
          if (!current.settled) return
          unsubscribe()
          resolve(current.data)
        })
      })
    },
  }
}

function remoteModelCatalog(api: RunnerCatalogApi, deviceId: string) {
  let devices = catalogs.get(api)
  if (!devices) catalogs.set(api, (devices = new Map()))
  let catalog = devices.get(deviceId)
  if (!catalog) devices.set(deviceId, (catalog = createRemoteModelCatalog(api, deviceId)))
  return catalog
}

/** Native models have to be present on the actual target before they can be preferred. */
export function useRemoteModelCatalog(
  api: RunnerCatalogApi | undefined,
  deviceId: string | null | undefined,
  enabled: boolean
) {
  const catalog = useMemo(
    () => (enabled && api && deviceId ? remoteModelCatalog(api, deviceId) : null),
    [api, deviceId, enabled]
  )
  const snapshot = useSyncExternalStore(
    catalog?.subscribe ?? subscribeIdleResource,
    catalog?.getSnapshot ?? getIdleResourceSnapshot
  )
  return {
    ...snapshot,
    pending: Boolean(catalog && !snapshot.settled),
    waitForModels: catalog?.waitForModels,
    reload: catalog?.reload,
  }
}
