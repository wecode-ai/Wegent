import { localModelIdFromModelName } from '@/features/model-settings/localModelSettings'
import {
  getRuntimeProvider,
  findRuntimeProvider,
  resolveProtectedTaskModelName as protectedTaskModelName,
} from '@/providers'
import { useCallback, useMemo } from 'react'
import { resolveRemoteModelDeviceId } from '@/lib/workbench-device'
import { modelSelectionKey, withoutPersistentMode } from '@/lib/model-ui'
import { modelCatalogIndex } from '@wegent/collaboration/controls/model-selector-utils'
import { usePersistentModeEnabled } from '@/features/app-preferences/useAppPreferencesState'
import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'
import {
  inferRuntimeName,
  resolveAutomaticModel,
  restoreSessionPermissions,
  restoreSessionModelSelection,
} from '@/features/workbench/runtimeModelSelection'
import type { StandInExecutorApi } from '@/api/standIn'
import { currentAntigravityBilling, deviceAntigravityBilling } from './useConversationToolSelection'
import { billingModel, followsAntigravityBilling } from './antigravityBillingPicker'
import {
  modelFromTaskSnapshot,
  providerExecutionToolId,
  restoreNativeModelOptions,
} from '@wegent/chat-core/runtime-model-selection'
import type {
  DeviceInfo,
  ModelOptions,
  ModelSelectionConfig,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  UnifiedModel,
  UnifiedModelListResponse,
} from '@/types/api'
import type { RuntimeTaskModelSelectionControls } from './workbenchContextTypes'
import type { ScopedModelSelection } from './workbenchModelSource'
import { runtimeModelSelectionIndex, modelSelectionFromRuntimeHandle } from './runtimeContextUsage'
import { getRuntimeTaskChatScopeKey } from './workbenchProviderHelpers'

function matchesRuntimeModel(
  provider: NonNullable<ReturnType<typeof findRuntimeProvider>>,
  model: UnifiedModel
) {
  return (
    provider.modelPolicy.matchesModel(model) ||
    (isCloudModelType(model.type) && inferRuntimeName(model) === provider.id)
  )
}

interface RuntimeTaskModelStore {
  catalogDeviceId: string | null
  providerInstances?: UnifiedModelListResponse['providerInstances']
  models: UnifiedModel[]
  hasSelectionForScope: (scopeKey: string) => boolean
  /** Resolve the scoped selection against the current catalog when available. */
  getScopedSelection: (scopeKey: string) => ScopedModelSelection | undefined
  getSelectedModelOptionsForScope: (scopeKey: string, sessionPermission?: string) => ModelOptions
  setSelectionForScope: (
    scopeKey: string,
    model: UnifiedModel | null,
    options?: ModelOptions,
    restoredSelectionConfig?: ModelSelectionConfig | null,
    persist?: boolean
  ) => void
  setSelectedModelForScope: (scopeKey: string, model: UnifiedModel | null) => void
  setSelectedModelAndOptionsForScope: (
    scopeKey: string,
    model: UnifiedModel,
    options: ModelOptions
  ) => void
  setSelectedModelOptionForScope: (scopeKey: string, optionId: string, value: string) => void
}

interface UseRuntimeTaskModelSelectionOptions {
  devices: DeviceInfo[]
  readCatalog?: StandInExecutorApi['catalog']
  userId: number
  resolveTask: (address: RuntimeTaskAddress) => RuntimeTaskSummary | null
  modelStore: RuntimeTaskModelStore
  /**
   * The model store validates the active task's saved selection, including a
   * persisted cloud reference that the discovery catalog no longer lists.
   * Return its readiness for the addressed task, or null for another task.
   */
  resolveActiveTaskSelectionReady?: (address: RuntimeTaskAddress) => boolean | null
}

function runtimeTaskModelScopeKey(userId: number, address: RuntimeTaskAddress): string {
  return `user:${userId}:${getRuntimeTaskChatScopeKey(address)}`
}

export function useRuntimeTaskModelSelection({
  devices,
  readCatalog,
  userId,
  resolveTask,
  modelStore,
  resolveActiveTaskSelectionReady,
}: UseRuntimeTaskModelSelectionOptions) {
  const persistentModeEnabled = usePersistentModeEnabled()
  const {
    catalogDeviceId,
    providerInstances,
    getScopedSelection,
    getSelectedModelOptionsForScope,
    hasSelectionForScope,
    models,
    setSelectedModelAndOptionsForScope,
    setSelectedModelForScope,
    setSelectedModelOptionForScope,
    setSelectionForScope,
  } = modelStore
  const deviceBilling = useMemo(
    () => deviceAntigravityBilling(providerInstances),
    [providerInstances]
  )
  const modelIndex = useMemo(() => {
    const codex = getRuntimeProvider('codex')
    const automatic = resolveAutomaticModel(models)
    const selectableCodex = (model: UnifiedModel) =>
      !model.compatibilityDisabled && model.isActive !== false && matchesRuntimeModel(codex, model)
    return {
      selection: runtimeModelSelectionIndex(models),
      byKey: modelCatalogIndex(models).byKey,
      automatic,
      automaticCodex:
        automatic && selectableCodex(automatic)
          ? automatic
          : (models.find(selectableCodex) ?? null),
    }
  }, [models])
  const resolveRuntimeTaskModelSelection = useCallback(
    (
      address: RuntimeTaskAddress,
      task = resolveTask(address)
    ): RuntimeTaskModelSelectionControls & { hasScopedOptions?: boolean } => {
      const handleSelection = modelSelectionFromRuntimeHandle(address.runtimeHandle)
      const selectionResolved = Boolean(task || handleSelection)
      // A loaded summary without a selection uses the runtime's native model.
      const taskHandle = task?.runtimeHandle ?? address.runtimeHandle
      const taskSelection = restoreSessionModelSelection(
        task ? (task.modelSelection ?? null) : handleSelection,
        taskHandle?.runtimePermissionProfile,
        taskHandle?.claudePermissionMode
      )
      const storedOptions =
        taskSelection?.options ??
        restoreSessionPermissions(
          {},
          taskHandle?.runtimePermissionProfile,
          taskHandle?.claudePermissionMode
        )
      const taskOptions = persistentModeEnabled
        ? storedOptions
        : withoutPersistentMode(storedOptions)
      const fixedModelName = protectedTaskModelName(address, task)
      if (fixedModelName) {
        const snapshot = modelFromTaskSnapshot(taskSelection)
        return {
          fixedModelName,
          selectionResolved: true,
          selectionReady: true,
          taskSelection,
          activeModel: snapshot,
          selectedModel: snapshot,
          selectedModelOptions: restoreNativeModelOptions(snapshot, taskOptions),
        }
      }
      const catalogTaskModel = modelIndex.selection.find(taskSelection)
      const snapshot = catalogTaskModel ? null : modelFromTaskSnapshot(taskSelection)
      // The runner qualifies a local model with its device provider ID. The UI
      // catalog uses "local". Borrow only the label, never routing or readiness.
      const localId = snapshot?.type === 'runtime' && localModelIdFromModelName(snapshot.name)
      const label =
        localId && taskSelection?.options?.runnerModelProvider === `local-${localId}`
          ? modelIndex.selection.find({ modelName: snapshot.name, modelType: 'runtime' })
              ?.displayName
          : null
      const taskModel =
        catalogTaskModel ?? (snapshot && label ? { ...snapshot, displayName: label } : snapshot)
      const scopeKey = runtimeTaskModelScopeKey(userId, address)
      // Read the ref-backed value, not the last rendered state: a retry sent
      // immediately after picking a model must use that model. An entry with no
      // model (for example a restored placeholder) is not authoritative and
      // must not hide the conversation's saved model. Reject any stale scoped
      // model whose runtime/ACP provider no longer matches the active segment.
      const taskProvider = findRuntimeProvider(task?.runtime ?? address.runtime)
      const taskProviderInstanceId =
        typeof (task?.runtimeHandle ?? address.runtimeHandle)?.providerInstanceId === 'string'
          ? ((task?.runtimeHandle ?? address.runtimeHandle)?.providerInstanceId as string)
          : undefined
      const scopedSelection = getScopedSelection(scopeKey)
      const rawScopedModel = scopedSelection?.model ?? null
      const scopedModelInstanceId =
        typeof rawScopedModel?.config?.providerInstanceId === 'string'
          ? rawScopedModel.config.providerInstanceId
          : rawScopedModel?.runtime?.family === 'acp' &&
              typeof rawScopedModel.runtime.provider === 'string'
            ? rawScopedModel.runtime.provider
            : undefined
      const scopedModelMatchesTaskProvider =
        !rawScopedModel ||
        !taskProvider ||
        ((matchesRuntimeModel(taskProvider, rawScopedModel) ||
          (taskProvider.capabilities.supportsNativeCliFallback &&
            catalogTaskModel !== null &&
            modelSelectionKey(rawScopedModel) === modelSelectionKey(catalogTaskModel))) &&
          (!taskProviderInstanceId ||
            !scopedModelInstanceId ||
            scopedModelInstanceId === taskProviderInstanceId))
      const scopedModel = scopedModelMatchesTaskProvider ? rawScopedModel : null
      const hasScopedModel = Boolean(scopedModel)
      const hasScopedOptions = hasSelectionForScope(scopeKey) && scopedModelMatchesTaskProvider
      // A restored or legacy conversation has no saved Wework model. Only pick a
      // catalog automatic model when the task's runtime provider requires a catalog
      // model AND the automatic model belongs to that runtime provider — never leak
      // Codex's automatic model into a native-fallback Claude Code or ACP segment.
      const automaticModel =
        selectionResolved && !taskSelection && !hasScopedModel
          ? !taskProvider
            ? modelIndex.automatic
            : taskProvider.id === 'codex'
              ? modelIndex.automaticCodex
              : null
          : null
      const effectiveModel = scopedModel ?? taskModel ?? automaticModel
      const hasUsableSelection = selectionResolved || hasScopedModel
      const nativeFallbackReady =
        selectionResolved &&
        !taskSelection &&
        !hasScopedModel &&
        taskProvider?.capabilities.requiresModelCatalogReady === false
      // Validate the saved selection, including its provider identity, rather
      // than the synthesized snapshot. For a picked model, prefer the refreshed
      // catalog copy's compatibility flag but do not require the catalog to
      // contain it yet: a just-created model can be missing from a stale list.
      const scopedCatalogModel = scopedModel
        ? (modelIndex.byKey.get(modelSelectionKey(scopedModel)) ?? null)
        : null
      const selectedModelAvailable = hasScopedModel
        ? Boolean(
            scopedModel &&
            !(scopedCatalogModel?.compatibilityDisabled ?? scopedModel.compatibilityDisabled)
          )
        : catalogTaskModel
          ? !catalogTaskModel.compatibilityDisabled
          : Boolean(automaticModel) || nativeFallbackReady
      const scopedModelOptions = hasScopedOptions
        ? getSelectedModelOptionsForScope(scopeKey, taskOptions.permissionMode)
        : null
      // The provider validates the focused task's persisted selection, which can
      // resolve a hidden cloud model that the discovery catalog omits. Reuse that
      // validation instead of treating the absent catalog entry as unavailable.
      const activeTaskSelectionReady = resolveActiveTaskSelectionReady?.(address) === true
      const savedOptions = restoreNativeModelOptions(taskModel, taskOptions)
      const selectedModelOptions =
        scopedModelOptions === null
          ? savedOptions
          : hasScopedModel
            ? scopedModelOptions
            : { ...savedOptions, ...scopedModelOptions }
      const handle = task?.runtimeHandle ?? address.runtimeHandle
      const owner = handle?.providerInstanceId
      // A global send guard can also inspect another pane's explicit selection.
      // Only the catalog of the addressed device can decide its availability.
      const billingEligible =
        typeof owner === 'string' &&
        catalogDeviceId === resolveRemoteModelDeviceId(devices, address.deviceId) &&
        followsAntigravityBilling(
          providerExecutionToolId(owner),
          address,
          handle,
          effectiveModel,
          taskOptions
        )
      const billing = billingEligible
        ? catalogDeviceId
          ? deviceBilling
          : currentAntigravityBilling(readCatalog, address.deviceId)
        : undefined
      const billingKnown = billing?.known === true
      const selectedModel =
        billingKnown && typeof owner === 'string'
          ? billingModel(models, billing.useAppKey, owner, effectiveModel, selectedModelOptions)
          : effectiveModel
      return {
        // A model chosen in this pane is authoritative even before the task
        // summary arrives. An empty scoped entry is not.
        selectionResolved: hasUsableSelection || activeTaskSelectionReady,
        hasScopedOptions,
        selectionRevision: scopedSelection?.revision ?? 0,
        activeSegmentId: task?.activeSegmentId,
        // A resolved conversation whose saved model was deleted is not ready
        // to send, but it must stay recoverable: the selector remains usable
        // so the user can choose a replacement. An eligible Antigravity task
        // also stays unready until the applicable billing choice is known.
        selectionReady: billingEligible
          ? billingKnown && hasUsableSelection && Boolean(selectedModel)
          : activeTaskSelectionReady || (hasUsableSelection && selectedModelAvailable),
        ...(billingEligible &&
          (!billingKnown || !selectedModel) && { billingModelUnavailable: true }),
        taskSelection,
        activeModel: taskModel,
        ...((task?.runtimeHandle ?? address.runtimeHandle)?.modelProviderRouting === 'thread'
          ? { supportsModelProviderSwitch: true }
          : {}),
        // A pane can retain these controls while billing changes. Keep the
        // original choice available for re-resolution without enabling send.
        selectedModel: selectedModel ?? effectiveModel,
        selectedModelOptions,
      }
    },
    [
      catalogDeviceId,
      deviceBilling,
      devices,
      getScopedSelection,
      getSelectedModelOptionsForScope,
      hasSelectionForScope,
      modelIndex,
      models,
      readCatalog,
      persistentModeEnabled,
      resolveActiveTaskSelectionReady,
      resolveTask,
      userId,
    ]
  )
  const ensureTaskSelection = useCallback(
    (address: RuntimeTaskAddress) => {
      const selection = resolveRuntimeTaskModelSelection(address)
      if (selection.fixedModelName) return null
      const scopeKey = runtimeTaskModelScopeKey(userId, address)
      // A segment event can arrive before the send receipt. An option edit must
      // use the same provider as the reader, even if the old choice is cached.
      if (
        !selection.hasScopedOptions &&
        (selection.selectionReady || hasSelectionForScope(scopeKey))
      ) {
        // Never promote an unavailable task snapshot into a catalog selection.
        setSelectionForScope(
          scopeKey,
          selection.selectionReady ? selection.selectedModel : null,
          selection.selectedModelOptions,
          selection.taskSelection
        )
      }
      return scopeKey
    },
    [hasSelectionForScope, resolveRuntimeTaskModelSelection, setSelectionForScope, userId]
  )
  const setRuntimeTaskSelectedModel = useCallback(
    (address: RuntimeTaskAddress, model: UnifiedModel | null) => {
      const scope = ensureTaskSelection(address)
      if (scope) setSelectedModelForScope(scope, model)
    },
    [ensureTaskSelection, setSelectedModelForScope]
  )
  const setRuntimeTaskSelectedModelAndOptions = useCallback(
    (
      address: RuntimeTaskAddress,
      model: UnifiedModel | null,
      options: ModelOptions,
      origin?: 'handoff'
    ) => {
      const scope = ensureTaskSelection(address)
      if (!scope) return
      if (origin === 'handoff') {
        // The accepted launch supersedes local edits even for a catalog match.
        setSelectionForScope(scope, model, options)
      } else if (model) {
        setSelectedModelAndOptionsForScope(scope, model, options)
      } else {
        setSelectionForScope(scope, null, options, null, false)
      }
    },
    [ensureTaskSelection, setSelectedModelAndOptionsForScope, setSelectionForScope]
  )
  const setRuntimeTaskSelectedModelOption = useCallback(
    (address: RuntimeTaskAddress, optionId: string, value: string) => {
      const scope = ensureTaskSelection(address)
      if (scope) setSelectedModelOptionForScope(scope, optionId, value)
    },
    [ensureTaskSelection, setSelectedModelOptionForScope]
  )

  return {
    resolveRuntimeTaskModelSelection,
    setRuntimeTaskSelectedModel,
    setRuntimeTaskSelectedModelAndOptions,
    setRuntimeTaskSelectedModelOption,
  }
}
