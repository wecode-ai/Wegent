import { useCallback, useId, useMemo, useSyncExternalStore } from 'react'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import {
  RUNTIME_COMMAND_APPROVAL_OPTION,
  runtimeCommandApprovalMode,
} from '@wegent/chat-core/runtime-permission'
import { logModelLoading } from '@/lib/model-loading-diagnostics'
import {
  MODEL_SELECTION_OPTION,
  getDefaultModelOptions,
  inferModelFamily,
  isSameModelSelection,
  normalizeModelOptions,
  withoutPersistentMode,
} from '@/lib/model-ui'
import { usePersistentModeEnabled } from '@/features/app-preferences/useAppPreferencesState'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import {
  modelSelectionIdentityDiagnostics,
  modelSelectionScopeFingerprint,
} from './modelSelectionDiagnostics'
import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'
import { createWorkbenchModelSource } from './workbenchModelSource'
import {
  DEFAULT_MODEL_SCOPE_KEY,
  deriveWorkbenchModelSelection,
  getSelectionKey,
  toSelectionConfig,
  toDefaultModelSelectionConfig,
  type UseWorkbenchModelsOptions,
} from './workbenchModelSelection'

export function useWorkbenchModels({
  api,
  locked,
  enabled = true,
  deviceId = null,
  cloudOnly = false,
  filterModel,
  scopeKey = DEFAULT_MODEL_SCOPE_KEY,
  persistSelection = true,
  selectionConfig,
  defaultSelectionConfig,
  fallbackWhenConfiguredModelUnavailable = true,
  selectionReady = true,
  onSelectionChange,
  onScopedCommandApprovalChange,
  onSelectionBlocked,
}: UseWorkbenchModelsOptions) {
  const traceId = useId()
  const source = useMemo(() => createWorkbenchModelSource(api, traceId), [api, traceId])
  const persistentModeEnabled = usePersistentModeEnabled()
  const getSelectedModelOptionsForScope = useCallback(
    (scope: string, sessionPermission?: string) => {
      const options = source.getSelectedModelOptionsForScope(scope, sessionPermission)
      return persistentModeEnabled ? options : withoutPersistentMode(options)
    },
    [source, persistentModeEnabled]
  )
  const derive = useCallback(
    (snapshot = source.getSnapshot()) => {
      const catalog = source.getCatalog(filterModel)
      return deriveWorkbenchModelSelection(
        snapshot,
        catalog,
        source.getScopedSelection(scopeKey, catalog),
        {
          api,
          locked,
          enabled,
          deviceId,
          cloudOnly,
          filterModel,
          scopeKey,
          persistSelection,
          selectionConfig,
          defaultSelectionConfig,
          fallbackWhenConfiguredModelUnavailable,
          selectionReady,
        }
      )
    },
    [
      source,
      api,
      locked,
      enabled,
      deviceId,
      cloudOnly,
      filterModel,
      scopeKey,
      persistSelection,
      selectionConfig,
      defaultSelectionConfig,
      fallbackWhenConfiguredModelUnavailable,
      selectionReady,
    ]
  )
  const resolveInput = useCallback(() => {
    const view = derive()
    return {
      enabled,
      selectionReady,
      deviceId,
      cloudOnly,
      scopeKey,
      models: source.getCatalog(filterModel).models,
      config: view.effectiveSelectionConfig,
      selectionKey: view.selectionKey,
      fallback: fallbackWhenConfiguredModelUnavailable,
      configuredFingerprint: modelSelectionIdentityDiagnostics(selectionConfig)?.fingerprint ?? 0,
      filterModel,
      isSelectionReady: view.isSelectionReady,
      selectedModelAvailable: view.selectedModelAvailable,
    }
  }, [
    derive,
    enabled,
    selectionReady,
    deviceId,
    cloudOnly,
    scopeKey,
    source,
    filterModel,
    fallbackWhenConfiguredModelUnavailable,
    selectionConfig,
  ])
  const subscribe = useCallback(
    (notify: () => void) => source.subscribe(notify, resolveInput),
    [source, resolveInput]
  )
  const snapshot = useSyncExternalStore(subscribe, source.getSnapshot, source.getSnapshot)
  const modelView = useMemo(() => derive(snapshot), [derive, snapshot])
  const {
    selectedModel,
    selectedModelOptions: rawOptions,
    selectionKey,
    selectedModelAvailable,
    configuredModelUnavailable,
    isSelectionReady,
    effectiveSelectionConfig,
  } = modelView
  // Capture the pane's selection at render time, but only fingerprint it for a diagnostic read.
  const isCatalogReady = enabled && snapshot.hasCompletedModelLoad
  const getModelSelectionDiagnostics = useCallback(
    () => ({
      scopeFingerprint: modelSelectionScopeFingerprint(scopeKey),
      configured: modelSelectionIdentityDiagnostics(selectionConfig),
      effective: modelSelectionIdentityDiagnostics(effectiveSelectionConfig),
      selected: modelSelectionIdentityDiagnostics(
        selectedModel ? toSelectionConfig(selectedModel, rawOptions) : null
      ),
      catalogReady: isCatalogReady,
      selectionReady: isSelectionReady,
    }),
    [
      scopeKey,
      selectionConfig,
      effectiveSelectionConfig,
      selectedModel,
      rawOptions,
      isCatalogReady,
      isSelectionReady,
    ]
  )
  const selectedModelOptions = useMemo(
    () => (persistentModeEnabled ? rawOptions : withoutPersistentMode(rawOptions)),
    [persistentModeEnabled, rawOptions]
  )
  const models = source.getCatalog(filterModel).models
  const refreshModels = source.refreshModels
  useDOMEvent<Event>(
    'window',
    LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
    () => {
      if (cloudOnly || deviceId) return
      api.refresh?.({ scope: 'local' })
      void source.loadModels()
    },
    { enabled }
  )
  useWindowEvent(
    'online',
    () => {
      void source.loadModels()
    },
    { enabled }
  )
  const applySelectedModelForScope = useCallback(
    (
      targetScopeKey: string,
      model: UnifiedModel | null,
      resolveOptions: (
        model: UnifiedModel | null,
        currentModel: UnifiedModel | null,
        currentOptions: ModelOptions
      ) => ModelOptions,
      persist: boolean
    ) => {
      if (locked) {
        onSelectionBlocked?.('locked', model)
        return
      }
      if (model?.compatibilityDisabled) {
        onSelectionBlocked?.(model.compatibilityDisabledReason ?? 'runtime_family_mismatch', model)
        return
      }
      const currentSelection = source.getSelectedModelForScope(targetScopeKey)
      const currentOptions = getSelectedModelOptionsForScope(targetScopeKey)
      const resolved = resolveOptions(model, currentSelection, currentOptions)
      const nextOptions = persistentModeEnabled ? resolved : withoutPersistentMode(resolved)
      const commandApproval = currentOptions[RUNTIME_COMMAND_APPROVAL_OPTION]
      if (model && commandApproval !== undefined) {
        nextOptions[RUNTIME_COMMAND_APPROVAL_OPTION] ??= commandApproval
      }
      logModelLoading(traceId, 'workbench.selection_changed', {
        scopeFingerprint: modelSelectionScopeFingerprint(targetScopeKey),
        previousModelFingerprint:
          modelSelectionIdentityDiagnostics(
            currentSelection ? toSelectionConfig(currentSelection, currentOptions) : null
          )?.fingerprint ?? 0,
        selectedModelFingerprint:
          modelSelectionIdentityDiagnostics(model ? toSelectionConfig(model, nextOptions) : null)
            ?.fingerprint ?? 0,
        persist,
      })
      const sameRuntimeModel =
        model?.type === 'runtime' && isSameModelSelection(currentSelection, model)
      if (sameRuntimeModel && currentOptions.runnerModelProvider) {
        nextOptions.runnerModelProvider = currentOptions.runnerModelProvider
      } else {
        delete nextOptions.runnerModelProvider
      }
      // A manual choice must win over any restore lookup that is still in
      // flight; its late result or a 404 must not overwrite this selection.
      const localOnly = !persist || nextOptions.reasoning === 'persistent'
      source.select(targetScopeKey, model, nextOptions, localOnly && Boolean(model))
      const restoringEffort =
        sameRuntimeModel &&
        currentOptions.reasoning === 'persistent' &&
        nextOptions.reasoning === currentOptions.reasoningBeforePersistent &&
        nextOptions[MODEL_SELECTION_OPTION] === currentOptions[MODEL_SELECTION_OPTION] &&
        nextOptions.speed === currentOptions.speed
      if (model && !localOnly && !restoringEffort) {
        onSelectionChange?.(toSelectionConfig(model, nextOptions))
      }
    },
    [
      source,
      locked,
      onSelectionBlocked,
      onSelectionChange,
      traceId,
      getSelectedModelOptionsForScope,
      persistentModeEnabled,
    ]
  )

  const setSelectedModelForScope = useCallback(
    (targetScopeKey: string, model: UnifiedModel | null, persist = false) => {
      applySelectedModelForScope(
        targetScopeKey,
        model,
        (nextModel, currentModel, currentOptions) => {
          const currentFamily = currentModel ? inferModelFamily(currentModel) : null
          const nextFamily = nextModel ? inferModelFamily(nextModel) : null
          return currentFamily === nextFamily
            ? normalizeModelOptions(nextModel, currentOptions)
            : getDefaultModelOptions(nextModel)
        },
        persist
      )
    },
    [applySelectedModelForScope]
  )

  const setSelectedModel = useCallback(
    (model: UnifiedModel | null) => {
      setSelectedModelForScope(scopeKey, model, persistSelection)
    },
    [persistSelection, scopeKey, setSelectedModelForScope]
  )

  const setSelectedModelAndOptionsForScope = useCallback(
    (targetScopeKey: string, model: UnifiedModel, options: ModelOptions, persist = false) => {
      applySelectedModelForScope(
        targetScopeKey,
        model,
        nextModel => normalizeModelOptions(nextModel, options),
        persist
      )
    },
    [applySelectedModelForScope]
  )

  const setSelectedModelAndOptions = useCallback(
    (model: UnifiedModel, options: ModelOptions) => {
      setSelectedModelAndOptionsForScope(scopeKey, model, options, persistSelection)
    },
    [persistSelection, scopeKey, setSelectedModelAndOptionsForScope]
  )

  const setSelectedModelOptionForScope = useCallback(
    (targetScopeKey: string, optionId: string, value: string, persist = false) => {
      if (locked) return
      const current = getSelectedModelOptionsForScope(targetScopeKey)
      if (!persistentModeEnabled && optionId === 'reasoning' && value === 'persistent') return
      const nextOptions = { ...current, [optionId]: value }
      const currentModel = source.getSelectedModelForScope(targetScopeKey)
      if (
        currentModel &&
        optionId === 'reasoning' &&
        (value === 'persistent' || current.reasoning === 'persistent')
      ) {
        if (value === 'persistent' && current.reasoning !== 'persistent') {
          nextOptions.reasoningBeforePersistent = current.reasoning
        }
        setSelectedModelAndOptionsForScope(targetScopeKey, currentModel, nextOptions, persist)
        return
      }
      if (optionId === 'collaborationMode') {
        logModelLoading(traceId, 'workbench.collaboration_mode_selected', {
          runtimeTaskScope: targetScopeKey.includes(':runtime:'),
          planMode: value === 'plan',
          persist,
        })
      }
      source.option(targetScopeKey, nextOptions, optionId)
      if (!persist) {
        if (optionId === RUNTIME_COMMAND_APPROVAL_OPTION) {
          onScopedCommandApprovalChange?.(runtimeCommandApprovalMode(nextOptions))
        }
        return
      }
      const defaults = withoutPersistentMode(nextOptions)
      if (currentModel) {
        onSelectionChange?.(toSelectionConfig(currentModel, defaults))
      } else {
        onSelectionChange?.(toDefaultModelSelectionConfig(defaults))
      }
    },
    [
      source,
      locked,
      getSelectedModelOptionsForScope,
      persistentModeEnabled,
      setSelectedModelAndOptionsForScope,
      onSelectionChange,
      onScopedCommandApprovalChange,
      traceId,
    ]
  )

  const setSelectedModelOption = useCallback(
    (optionId: string, value: string) => {
      setSelectedModelOptionForScope(scopeKey, optionId, value, persistSelection)
    },
    [persistSelection, scopeKey, setSelectedModelOptionForScope]
  )

  const setSelectionForScope = useCallback(
    (
      targetScopeKey: string,
      model: UnifiedModel | null,
      options: ModelOptions = {},
      restoredSelectionConfig?: ModelSelectionConfig | null,
      persist = false
    ) => {
      const allowed = persistentModeEnabled ? options : withoutPersistentMode(options)
      const nextOptions = model ? normalizeModelOptions(model, allowed) : allowed
      const persistedSelection =
        persist && model ? toSelectionConfig(model, withoutPersistentMode(nextOptions)) : null
      logModelLoading(traceId, 'workbench.selection_seeded', {
        scopeFingerprint: modelSelectionScopeFingerprint(targetScopeKey),
        selectedModelFingerprint:
          modelSelectionIdentityDiagnostics(model ? toSelectionConfig(model, nextOptions) : null)
            ?.fingerprint ?? 0,
        persist,
      })
      const restoredSelectionKey =
        restoredSelectionConfig === undefined
          ? persistedSelection
            ? getSelectionKey(persistedSelection)
            : selectionKey
          : getSelectionKey(restoredSelectionConfig)
      source.seed(targetScopeKey, model, nextOptions, restoredSelectionKey)
      if (persistedSelection) {
        onSelectionChange?.(persistedSelection)
      }
    },
    [source, onSelectionChange, selectionKey, traceId, persistentModeEnabled]
  )

  const getSelectedModel = useCallback(
    () => source.getSelectedModelForScope(scopeKey),
    [source, scopeKey]
  )
  const getSelectedModelOptions = useCallback(
    () => getSelectedModelOptionsForScope(scopeKey),
    [getSelectedModelOptionsForScope, scopeKey]
  )
  const { hasSelectionForScope, getSelectedModelForScope } = source

  return {
    models,
    refreshModels,
    selectedModel,
    selectedModelOptions,
    getModelSelectionDiagnostics,
    isCatalogReady,
    selectedModelAvailable,
    isSelectionReady,
    isConfiguredModelUnavailable: configuredModelUnavailable,
    setSelectedModel,
    setSelectedModelAndOptions,
    setSelectedModelOption,
    setSelectedModelForScope,
    setSelectedModelAndOptionsForScope,
    setSelectedModelOptionForScope,
    setSelectionForScope,
    getSelectedModel,
    getSelectedModelOptions,
    hasSelectionForScope,
    getScopedSelection: source.getScopedSelection,
    getSelectedModelForScope,
    getSelectedModelOptionsForScope,
    selectionRevision: snapshot.selectionRevision,
    isLoading: enabled && (snapshot.isLoading || snapshot.deviceCatalogLoading),
    error: enabled ? snapshot.error : null,
    catalogDeviceId: deviceId,
    providerInstances: enabled ? snapshot.providerInstances : undefined,
    deviceCatalogLoading: enabled && snapshot.deviceCatalogLoading,
    deviceCatalogError: enabled ? snapshot.deviceCatalogError : null,
  }
}
