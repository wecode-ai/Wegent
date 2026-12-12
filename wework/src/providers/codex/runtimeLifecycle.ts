import type {
  LocalExecutorRequest,
  RuntimeBundledPluginSyncResult,
  RuntimeCatalogWriteResult,
  RuntimeLoadedModelsResult,
  RuntimeProviderLifecycleService,
  RuntimeRestartResult,
} from '../contracts'

const MODELS_LIST_RPC_METHOD = 'runtime.codex.models.list'

export const codexLifecycleService: RuntimeProviderLifecycleService = {
  unavailableErrorCode: 'codex_not_installed',
  unavailableErrorMessage: 'Codex is not installed on this device',
  catalogNotLoadedErrorCode: 'codex_catalog_not_loaded',

  isRuntimeFeatureAvailable(features: Record<string, unknown> | null | undefined): boolean {
    return features?.codexAvailable !== false
  },

  async updateRuntimeConfig(
    request: LocalExecutorRequest,
    config: { proxyUrl: string | null }
  ): Promise<void> {
    await request('runtime.codex.runtime_config.update', config)
  },

  ensureRuntimeStarted(
    request: LocalExecutorRequest
  ): Promise<{ ready: boolean; initializeElapsedMs?: number }> {
    return request<{ ready: boolean; initializeElapsedMs?: number }>('runtime.codex.ensure_started')
  },

  restartRuntime(
    request: LocalExecutorRequest,
    options?: {
      ifIdle?: boolean
      force?: boolean
      catalogModelId?: string
      proxyUrl?: string | null
    }
  ): Promise<RuntimeRestartResult> {
    return request<RuntimeRestartResult>('runtime.codex.app_server.restart', options)
  },

  writeCustomModelCatalog(
    request: LocalExecutorRequest,
    params
  ): Promise<RuntimeCatalogWriteResult> {
    return request<RuntimeCatalogWriteResult>('runtime.codex.catalog.custom.write', params)
  },

  listLoadedModels(
    request: LocalExecutorRequest,
    params?: { includeHidden?: boolean }
  ): Promise<RuntimeLoadedModelsResult> {
    return request<RuntimeLoadedModelsResult>(MODELS_LIST_RPC_METHOD, params)
  },

  getStreamDebug(request: LocalExecutorRequest): Promise<{ enabled: boolean }> {
    return request<{ enabled: boolean }>('runtime.codex.stream_debug.get')
  },

  setStreamDebug(request: LocalExecutorRequest, enabled: boolean): Promise<{ enabled: boolean }> {
    return request<{ enabled: boolean }>('runtime.codex.stream_debug.set', { enabled })
  },

  syncBundledPlugin(
    request: LocalExecutorRequest,
    params: { pluginName: string; marketplacePath: string }
  ): Promise<{ status: 'ready' | 'deferred'; updated: boolean }> {
    return request<{ status: 'ready' | 'deferred'; updated: boolean }>(
      'runtime.codex.plugin.sync_bundled',
      params
    )
  },

  syncBundledPluginBatch(
    request: LocalExecutorRequest,
    params: { pluginNames: string[]; marketplacePath: string }
  ): Promise<RuntimeBundledPluginSyncResult[]> {
    return request<RuntimeBundledPluginSyncResult[]>('runtime.codex.plugin.sync_bundled', params)
  },

  reconcileBundledMarketplace(
    request: LocalExecutorRequest,
    params: { marketplaceId: string; source: string }
  ): Promise<{ marketplaceName: string; action: string }> {
    return request<{ marketplaceName: string; action: string }>(
      'runtime.codex.plugin.reconcile_bundled_marketplace',
      params
    )
  },

  failNextModelListForE2E(
    failNext: (method: string, message: string) => Promise<void>,
    message: string
  ): Promise<void> {
    return failNext(MODELS_LIST_RPC_METHOD, message)
  },
}
