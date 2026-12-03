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

async function readTargetNativeCatalog(api: RunnerCatalogApi, deviceId: string) {
  const { models, errors } = await api.catalog(deviceId)
  const available = (['codex', 'claude_code'] as const).flatMap(runtime => {
    const prefix = runtime === 'codex' ? 'codex_' : 'claude_'
    return errors?.some(error => error.startsWith(prefix))
      ? []
      : runnerModelCatalog(models, [], runtime).map(entry => entry.model)
  })
  return { models: available, incomplete: Boolean(errors?.length) }
}

export async function readTargetNativeModels(api: RunnerCatalogApi, deviceId: string) {
  return (await readTargetNativeCatalog(api, deviceId)).models
}

function createRemoteModelCatalog(api: RunnerCatalogApi, deviceId: string) {
  const resource = createAsyncResource(deviceId, () => readTargetNativeCatalog(api, deviceId), {
    refreshOnSubscribe: true,
  })
  return {
    ...resource,
    waitForModels() {
      const initial = resource.getSnapshot()
      if (initial.settled)
        return Promise.resolve(initial.error === undefined ? initial.data?.models : undefined)
      return new Promise<UnifiedModel[] | undefined>(resolve => {
        const unsubscribe = resource.subscribe(() => {
          const current = resource.getSnapshot()
          if (!current.settled) return
          unsubscribe()
          resolve(current.error === undefined ? current.data?.models : undefined)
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
  const data = snapshot.error === undefined ? snapshot.data : undefined
  return {
    ...snapshot,
    data: data?.models,
    status: data?.incomplete && snapshot.status === 'ready' ? 'error' : snapshot.status,
    pending: Boolean(catalog && !snapshot.settled),
    waitForModels: catalog?.waitForModels,
    reload: catalog?.reload,
  }
}
