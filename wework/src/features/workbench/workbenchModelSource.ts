import {
  antigravityCatalogModels,
  projectAntigravityCatalogModel,
  resolveAntigravityCommandApprovals,
} from './antigravityCatalogModels'
import type { ModelApi } from '@/api/models'
import type {
  DeviceModelCatalogError,
  ModelOptions,
  ModelSelectionConfig,
  UnifiedModel,
  UnifiedModelListResponse,
} from '@/types/api'
import { isSupportedModelFamily, normalizeModelOptions } from '@/lib/model-ui'
import {
  logModelLoading,
  observeModelLoadingMainThread,
  traceModelLoading,
} from '@/lib/model-loading-diagnostics'
import {
  modelSelectionIdentityDiagnostics,
  modelSelectionScopeFingerprint,
} from './modelSelectionDiagnostics'
import { findModelForSelection } from './runtimeContextUsage'
import { restoreNativeModelOptions } from '@wegent/chat-core/runtime-model-selection'
import {
  EMPTY_MODEL_OPTIONS,
  PERSISTED_CLOUD_MODEL_TYPES,
  findEquivalentModel,
  getSelectionKey,
  isDefinitiveModelLookupError,
  isPersistedCloudSelection,
  matchesConfiguredCloudIdentity,
  matchesConfiguredSelection,
  toSelectionConfig,
  withDraftPolicy,
} from './workbenchModelSelection'

export interface ModelSnapshot {
  availableModels: UnifiedModel[]
  providerInstances?: UnifiedModelListResponse['providerInstances']
  deviceCatalogLoading: boolean
  deviceCatalogError: DeviceModelCatalogError | null
  selectionRevision: number
  hasCompletedModelLoad: boolean
  isLoading: boolean
  error: Error | null
}

export interface ScopedModelSelection {
  model?: UnifiedModel | null
  options?: ModelOptions
  restoredKey?: string
  permissionEdited?: boolean
  localReplacement?: boolean
  transientLookupFailure?: boolean
  revision?: number
}

export interface ModelCatalog {
  models: UnifiedModel[]
  findEquivalent: (model: UnifiedModel) => UnifiedModel | undefined
}

export interface WorkbenchModelInput {
  enabled: boolean
  selectionReady: boolean
  deviceId?: string | null
  cloudOnly?: boolean
  scopeKey: string
  models: UnifiedModel[]
  config: ModelSelectionConfig | null
  selectionKey: string
  fallback: boolean
  configuredFingerprint: number
  filterModel?: (model: UnifiedModel) => boolean
  isSelectionReady: boolean
  selectedModelAvailable: boolean
}

/** Catalog requests and scoped selections share one authoritative, synchronously readable snapshot. */
export function createWorkbenchModelSource(api: ModelApi, traceId: string) {
  let snapshot: ModelSnapshot = {
    availableModels: [],
    providerInstances: undefined,
    deviceCatalogLoading: false,
    deviceCatalogError: null,
    selectionRevision: 0,
    hasCompletedModelLoad: false,
    isLoading: false,
    error: null,
  }
  let input: WorkbenchModelInput | undefined
  let lastSelectionIdentity: readonly number[] | undefined
  const listeners = new Set<() => void>()
  let loadRevision = 0
  let syncGeneration = 0
  const selections = new Map<string, ScopedModelSelection>()
  let validated: { scopeKey: string; selectionKey: string; models: UnifiedModel[] } | null = null
  let antigravityCommandApprovals: readonly unknown[] | null | undefined
  let stopApi: (() => void) | undefined
  let catalogAttached = false
  let apiAttached = false
  let stopObservation: (() => void) | undefined
  const stopCatalogObservation = () => {
    stopObservation?.()
    stopObservation = undefined
  }
  const patch = (value: Partial<ModelSnapshot>) => {
    snapshot = { ...snapshot, ...value }
  }
  let resolveInput: (() => WorkbenchModelInput) | undefined
  const selectionsByCatalog = new WeakMap<
    ModelCatalog,
    WeakMap<ScopedModelSelection, ScopedModelSelection>
  >()
  const latestSelection = new WeakMap<ScopedModelSelection, ScopedModelSelection>()
  let rawCatalog = snapshot.availableModels
  let unfilteredCatalog: ModelCatalog | undefined
  let filteredCatalogs = new WeakMap<
    NonNullable<WorkbenchModelInput['filterModel']>,
    ModelCatalog
  >()
  const getCatalog = (filter?: WorkbenchModelInput['filterModel']) => {
    if (rawCatalog !== snapshot.availableModels) {
      rawCatalog = snapshot.availableModels
      unfilteredCatalog = undefined
      filteredCatalogs = new WeakMap()
    }
    const cached = filter ? filteredCatalogs.get(filter) : unfilteredCatalog
    if (cached) return cached

    const models = filter ? rawCatalog.filter(filter) : rawCatalog
    const catalog = {
      models,
      findEquivalent: (model: UnifiedModel) => findEquivalentModel(models, model),
    }
    selectionsByCatalog.set(catalog, new WeakMap())
    if (filter) filteredCatalogs.set(filter, catalog)
    else unfilteredCatalog = catalog
    return catalog
  }
  const getScopedSelection = (scope: string, catalog = getCatalog(input?.filterModel)) => {
    const selection = selections.get(scope)
    if (!selection?.model) return selection
    const projections = selectionsByCatalog.get(catalog)
    const cached = projections?.get(selection)
    if (cached) return cached
    const previous = latestSelection.get(selection) ?? selection
    const current = catalog.findEquivalent(selection.model)
    if (!current) return previous
    const options = previous.options ?? EMPTY_MODEL_OPTIONS
    const model =
      selection.model.config?.providerInstanceId && selection.model.modelId !== current.modelId
        ? (findModelForSelection(catalog.models, toSelectionConfig(selection.model, options)) ??
          selection.model)
        : current
    const resolved = {
      ...previous,
      model,
      // The catalog may change while a draft still needs permission confirmation.
      options: withDraftPolicy(normalizeModelOptions(model, options), options),
    }
    projections?.set(selection, resolved)
    latestSelection.set(selection, resolved)
    return resolved
  }
  const patchSelection = (scope: string, value: ScopedModelSelection, revise = false) => {
    const previous = getScopedSelection(scope)
    const selection = {
      ...previous,
      ...value,
      revision: revise ? (previous?.revision ?? 0) + 1 : previous?.revision,
    }
    selections.set(scope, selection)
    const catalog = getCatalog(input?.filterModel)
    const equivalent = selection.model && catalog.findEquivalent(selection.model)
    if (equivalent && equivalent === selection.model)
      selectionsByCatalog.get(catalog)?.set(selection, selection)
  }
  const emit = () => {
    if (resolveInput) configure(resolveInput())
    listeners.forEach(listener => listener())
  }
  const writeSelection = (scope: string, model: UnifiedModel | null, options: ModelOptions) => {
    patchSelection(scope, { model, options, permissionEdited: false })
    patch({ selectionRevision: snapshot.selectionRevision + 1 })
  }
  const restore = async (request: WorkbenchModelInput, cancelled: () => boolean) => {
    const { scopeKey, models, config, fallback, configuredFingerprint } = request
    const revision = selections.get(scopeKey)?.revision ?? 0
    const stale = () => cancelled() || (selections.get(scopeKey)?.revision ?? 0) !== revision
    let model = findModelForSelection(models, config)
    let transientFailure = false
    let verified = Boolean(model)
    if (
      !model &&
      !fallback &&
      config?.modelName &&
      config.modelType &&
      PERSISTED_CLOUD_MODEL_TYPES.has(config.modelType) &&
      api.getModel
    ) {
      try {
        const managedModel = config.options?.weworkAntigravityModel
        model = await api.getModel(
          managedModel || config.modelName,
          config.modelType,
          'wework',
          'llm'
        )
        if (managedModel && model)
          model = projectAntigravityCatalogModel(model, antigravityCommandApprovals)
        if (stale()) return false
        verified = true
        if (
          !model ||
          model.type !== config.modelType ||
          !(managedModel
            ? matchesConfiguredSelection(model, config)
            : matchesConfiguredCloudIdentity(model, config))
        )
          model = null
      } catch (error) {
        if (stale()) return false
        if (isDefinitiveModelLookupError(error)) {
          model = null
          verified = true
        } else {
          const previous = getScopedSelection(scopeKey)?.model ?? null
          if (previous && !matchesConfiguredSelection(previous, config))
            writeSelection(scopeKey, null, EMPTY_MODEL_OPTIONS)
          model = getScopedSelection(scopeKey)?.model ?? null
          transientFailure = !model
        }
      }
      if (stale()) return false
    }
    if (transientFailure) {
      patchSelection(scopeKey, { transientLookupFailure: true })
      patch({})
      return false
    }
    if (verified) validated = { scopeKey, selectionKey: getSelectionKey(config), models }
    const options = model
      ? normalizeModelOptions(model, restoreNativeModelOptions(model, config?.options ?? {}))
      : (config?.options ?? {})
    logModelLoading(traceId, 'workbench.selection_restored', {
      runtimeTaskScope: scopeKey.includes(':runtime:'),
      planMode: options.collaborationMode === 'plan',
      scopeFingerprint: modelSelectionScopeFingerprint(scopeKey),
      configuredModelFingerprint: configuredFingerprint,
      restoredModelFingerprint: modelSelectionIdentityDiagnostics(config)?.fingerprint ?? 0,
      selectedModelFingerprint:
        modelSelectionIdentityDiagnostics(model ? toSelectionConfig(model, options) : null)
          ?.fingerprint ?? 0,
    })
    writeSelection(scopeKey, model, options)
    patchSelection(scopeKey, { transientLookupFailure: false, localReplacement: false })
    return true
  }
  const scheduleSync = () => {
    const request = input
    const generation = ++syncGeneration
    if (!request?.enabled || !request.selectionReady) return
    const cancelled = () => generation !== syncGeneration || !listeners.size
    void (async () => {
      await Promise.resolve()
      if (cancelled()) return
      const { scopeKey, models, config, selectionKey, fallback } = request
      const catalog = getCatalog(request.filterModel)
      const selection = getScopedSelection(scopeKey, catalog)
      const current = selection?.model ?? null
      const hasSelection = selection?.model !== undefined || selection?.options !== undefined
      const restored = selection?.restoredKey === selectionKey
      const configuredAvailable = Boolean(
        config?.modelName && findModelForSelection(models, config)
      )
      const inCatalog = Boolean(current && catalog.findEquivalent(current))
      const manual = Boolean(selection?.localReplacement && current && inCatalog)
      const needsValidation = Boolean(
        current && !fallback && isPersistedCloudSelection(current, config) && !inCatalog
      )
      const verified =
        validated?.scopeKey === scopeKey &&
        validated.selectionKey === selectionKey &&
        validated.models === models
      if (
        !manual &&
        (!hasSelection ||
          !restored ||
          (configuredAvailable && !current) ||
          (needsValidation && !verified))
      ) {
        const didRestore = await restore(request, cancelled)
        if (cancelled()) return
        if (!didRestore) {
          emit()
          return
        }
      }
      if (selections.get(scopeKey)?.restoredKey !== selectionKey) {
        patchSelection(scopeKey, { restoredKey: selectionKey })
        patch({})
      }
      emit()
    })()
  }
  const loadModels = async () => {
    if (!input?.enabled || !listeners.size) return
    const revision = ++loadRevision
    const loadTraceId = `${traceId}-${revision}`
    stopCatalogObservation()
    stopObservation = observeModelLoadingMainThread(loadTraceId)
    patch({ isLoading: true, error: null })
    emit()
    try {
      const response = await traceModelLoading(loadTraceId, 'workbench.catalog', () =>
        api.listModels(
          input?.deviceId || input?.cloudOnly
            ? {
                ...(input.deviceId ? { deviceId: input.deviceId } : {}),
                ...(input.cloudOnly ? { cloudOnly: true } : {}),
              }
            : undefined
        )
      )
      logModelLoading(loadTraceId, 'workbench.catalog_received', {
        modelCount: response.data.length,
        discarded: revision !== loadRevision || !listeners.size,
      })
      if (revision !== loadRevision || !listeners.size) return
      const models = response.data.filter(isSupportedModelFamily)
      antigravityCommandApprovals = resolveAntigravityCommandApprovals(models)
      patch({
        availableModels: [
          ...models,
          ...antigravityCatalogModels(models, antigravityCommandApprovals),
        ],
        providerInstances: response.providerInstances,
        deviceCatalogLoading: Boolean(response.deviceCatalogLoading),
        deviceCatalogError: response.deviceCatalogError ?? null,
      })
    } catch (error) {
      if (revision === loadRevision && listeners.size)
        patch({ error: error instanceof Error ? error : new Error('Failed to load models') })
    } finally {
      if (revision === loadRevision) {
        stopCatalogObservation()
        if (listeners.size) {
          patch({ hasCompletedModelLoad: true, isLoading: false })
          emit()
        }
      }
    }
  }
  const detachApi = () => {
    stopApi?.()
    stopApi = undefined
    apiAttached = false
  }
  const detachCatalog = () => {
    loadRevision += 1
    stopCatalogObservation()
    detachApi()
    catalogAttached = false
  }
  function configure(next: WorkbenchModelInput) {
    const previous = input
    input = next
    const sourceTargetChanged =
      (previous?.deviceId ?? null) !== (next.deviceId ?? null) ||
      Boolean(previous?.cloudOnly) !== Boolean(next.cloudOnly)
    const catalogChanged =
      previous?.enabled !== next.enabled ||
      previous.filterModel !== next.filterModel ||
      sourceTargetChanged
    if (catalogChanged && catalogAttached) detachCatalog()
    if (sourceTargetChanged && previous && (previous.enabled || next.enabled)) {
      validated = null
      antigravityCommandApprovals = undefined
      patch({
        availableModels: [],
        providerInstances: undefined,
        deviceCatalogLoading: Boolean(next.deviceId && !next.cloudOnly),
        deviceCatalogError: null,
        hasCompletedModelLoad: false,
      })
    }
    if (next.enabled && !catalogAttached) {
      catalogAttached = true
      queueMicrotask(() => {
        if (catalogAttached && listeners.size) void loadModels()
      })
    }
    if (next.enabled && !apiAttached) {
      apiAttached = true
      stopApi = api.subscribe?.(
        () => {
          void loadModels()
        },
        next.deviceId ? { deviceId: next.deviceId } : undefined
      )
    }
    if (previous?.enabled !== next.enabled || previous.selectionReady !== next.selectionReady)
      logModelLoading(traceId, 'workbench.gates', {
        enabled: next.enabled,
        selectionReady: next.selectionReady,
      })
    const selected = getScopedSelection(next.scopeKey)
    const selectedModel = selected?.model ?? null
    const selectedModelOptions = selected?.options ?? EMPTY_MODEL_OPTIONS
    const selectionDiagnostics = {
      scopeFingerprint: modelSelectionScopeFingerprint(next.scopeKey),
      configuredModelFingerprint: next.configuredFingerprint,
      effectiveModelFingerprint: modelSelectionIdentityDiagnostics(next.config)?.fingerprint ?? 0,
      selectedModelFingerprint:
        modelSelectionIdentityDiagnostics(
          selectedModel ? toSelectionConfig(selectedModel, selectedModelOptions) : null
        )?.fingerprint ?? 0,
      catalogReady: next.enabled && snapshot.hasCompletedModelLoad,
    }
    const selectionIdentity = [
      selectionDiagnostics.scopeFingerprint,
      selectionDiagnostics.configuredModelFingerprint,
      selectionDiagnostics.effectiveModelFingerprint,
      selectionDiagnostics.selectedModelFingerprint,
      Number(selectionDiagnostics.catalogReady),
    ]
    if (
      previous?.isSelectionReady !== next.isSelectionReady ||
      previous.selectedModelAvailable !== next.selectedModelAvailable ||
      previous.models.length !== next.models.length ||
      !lastSelectionIdentity ||
      selectionIdentity.some((value, index) => value !== lastSelectionIdentity?.[index])
    )
      logModelLoading(traceId, 'workbench.selection', {
        isSelectionReady: next.isSelectionReady,
        selectedModelAvailable: next.selectedModelAvailable,
        modelCount: next.models.length,
        ...selectionDiagnostics,
      })
    lastSelectionIdentity = selectionIdentity
    if (
      !previous ||
      previous.scopeKey !== next.scopeKey ||
      previous.models !== next.models ||
      previous.selectionKey !== next.selectionKey ||
      previous.fallback !== next.fallback ||
      previous.enabled !== next.enabled ||
      previous.selectionReady !== next.selectionReady
    )
      scheduleSync()
  }
  return {
    getSnapshot: () => snapshot,
    getCatalog,
    getScopedSelection,
    loadModels,
    refreshModels: () => {
      if (input?.enabled) {
        api.refresh?.(
          input.cloudOnly
            ? { scope: 'cloud' }
            : input.deviceId
              ? { deviceId: input.deviceId }
              : undefined
        )
        void loadModels()
      }
    },
    subscribe(notify: () => void, resolve: () => WorkbenchModelInput) {
      listeners.add(notify)
      resolveInput = resolve
      configure(resolve())
      return () => {
        listeners.delete(notify)
        if (!listeners.size) detachApi()
        queueMicrotask(() => {
          if (listeners.size) return
          detachCatalog()
          syncGeneration += 1
          input = undefined
          resolveInput = undefined
        })
      }
    },
    select(scope: string, model: UnifiedModel | null, options: ModelOptions, replacement: boolean) {
      const before = getScopedSelection(scope)
      const permissionEdited = Boolean(
        before?.permissionEdited && before.options?.permissionMode === options.permissionMode
      )
      patchSelection(
        scope,
        { model, options, localReplacement: replacement, permissionEdited },
        true
      )
      patch({ selectionRevision: snapshot.selectionRevision + 1 })
      emit()
      scheduleSync()
    },
    option(scope: string, options: ModelOptions, optionId: string) {
      patchSelection(
        scope,
        { options, ...(optionId === 'permissionMode' ? { permissionEdited: true } : {}) },
        true
      )
      patch({ selectionRevision: snapshot.selectionRevision + 1 })
      emit()
      scheduleSync()
    },
    seed(scope: string, model: UnifiedModel | null, options: ModelOptions, key: string) {
      patchSelection(scope, { model, options, restoredKey: key, permissionEdited: false }, true)
      patch({ selectionRevision: snapshot.selectionRevision + 1 })
      emit()
      scheduleSync()
    },
    getSelectedModelForScope: (scope: string) => getScopedSelection(scope)?.model ?? null,
    getSelectedModelOptionsForScope: (scope: string, sessionPermission?: string) => {
      const selection = getScopedSelection(scope)
      const options = selection?.options ?? EMPTY_MODEL_OPTIONS
      // An automatic selection can predate a newer lifecycle snapshot.
      return sessionPermission &&
        !selection?.permissionEdited &&
        options.permissionMode !== sessionPermission
        ? { ...options, permissionMode: sessionPermission }
        : options
    },
    hasSelectionForScope: (scope: string) => selections.get(scope)?.model !== undefined,
  }
}
