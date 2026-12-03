import { useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { runnerModelCatalog } from '@wegent/collaboration'
import type { WorkbenchServices } from './workbenchServices'
import type { ModelSelectionConfig } from '@/types/api'

type RunnerCatalogApi = Pick<NonNullable<WorkbenchServices['standInApi']>, 'catalog'>
type CatalogResource = ReturnType<typeof createRemoteModelCatalog>
const catalogs = new WeakMap<RunnerCatalogApi, Map<string, CatalogResource>>()

function createRemoteModelCatalog(api: RunnerCatalogApi, deviceId: string) {
  return createAsyncResource(
    deviceId,
    async () => {
      const { models } = await api.catalog(deviceId)
      return (['codex', 'claude_code'] as const).flatMap(runtime =>
        runnerModelCatalog(models, [], runtime).map(entry => entry.model)
      )
    },
    { refreshOnSubscribe: true }
  )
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
  recent: ModelSelectionConfig | null,
  enabled: boolean
) {
  const catalog = useMemo(
    () =>
      enabled && recent?.modelType === 'runtime' && api && deviceId
        ? remoteModelCatalog(api, deviceId)
        : null,
    [api, deviceId, enabled, recent?.modelType]
  )
  return useSyncExternalStore(
    catalog?.subscribe ?? subscribeIdleResource,
    catalog?.getSnapshot ?? getIdleResourceSnapshot
  )
}
