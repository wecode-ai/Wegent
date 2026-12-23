import { localModelIdFromModelName } from '@/features/model-settings/localModelSettings'
import { resolveProtectedTaskModelName as protectedTaskModelName } from '@/providers'
import { useCallback, useMemo } from 'react'
import { resolveRemoteModelDeviceId } from '@/lib/workbench-device'
import { modelSelectionKey, withoutPersistentMode } from '@/lib/model-ui'
import { modelCatalogIndex } from '@wegent/collaboration/controls/model-selector-utils'
import { usePersistentModeEnabled } from '@/features/app-preferences/useAppPreferencesState'
import { resolveAutomaticModel } from '@/features/workbench/runtimeModelSelection'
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
import { createModelSelectionIndex, modelSelectionFromRuntimeHandle } from './runtimeContextUsage'
import { getRuntimeTaskChatScopeKey } from './workbenchProviderHelpers'

interface RuntimeTaskModelStore {
  catalogDeviceId: string | null
  providerInstances?: UnifiedModelListResponse['providerInstances']
  models: UnifiedModel[]
  hasSelectionForScope: (scopeKey: string) => boolean
  /** Resolve the scoped selection against the current catalog when available. */
  getSelectedModelForScope: (scopeKey: string) => UnifiedModel | null
  getSelectedModelOptionsForScope: (scopeKey: string) => ModelOptions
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
    getSelectedModelForScope,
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
  const modelIndex = useMemo(
    () => ({
      selection: createModelSelectionIndex(models),
      byKey: modelCatalogIndex(models).byKey,
      automatic: resolveAutomaticModel(models),
    }),
    [models]
  )
  const resolveRuntimeTaskModelSelection = useCallback(
    (
      address: RuntimeTaskAddress,
      task = resolveTask(address)
    ): RuntimeTaskModelSelectionControls => {
      const handleSelection = modelSelectionFromRuntimeHandle(address.runtimeHandle)
      const selectionResolved = Boolean(task || handleSelection)
      // A loaded summary without a selection uses the runtime's native model.
      const taskSelection = task ? (task.modelSelection ?? null) : (handleSelection ?? null)
      const storedOptions = taskSelection?.options ?? {}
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
      // must not hide the conversation's saved model.
      const scopedModel = getSelectedModelForScope(scopeKey)
      const hasScopedModel = Boolean(scopedModel)
      const hasScopedOptions = hasSelectionForScope(scopeKey)
      // A restored or legacy conversation has no saved Wework model. It still
      // needs an explicit catalog model so the runtime does not fall back to an
      // unrelated native configuration. This catalog choice is shared by every
      // pane; it never borrows the focused pane's conversation selection.
      const automaticModel =
        selectionResolved && !taskSelection && !hasScopedModel ? modelIndex.automatic : null
      const effectiveModel = scopedModel ?? taskModel ?? automaticModel
      const hasUsableSelection = selectionResolved || hasScopedModel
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
          : Boolean(automaticModel)
      const scopedModelOptions = hasScopedOptions ? getSelectedModelOptionsForScope(scopeKey) : null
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
      getSelectedModelForScope,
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
      const task = resolveTask(address)
      if (protectedTaskModelName(address, task)) return null
      const scopeKey = runtimeTaskModelScopeKey(userId, address)
      if (!hasSelectionForScope(scopeKey)) {
        const selection = resolveRuntimeTaskModelSelection(address, task)
        // Seeding an unavailable saved model would make it look catalog-backed on
        // the next resolve: its synthesized snapshot has no compatibility flag.
        // Leave the scope unseeded so availability keeps coming from the task.
        if (selection.selectionReady) {
          setSelectionForScope(
            scopeKey,
            selection.selectedModel,
            selection.selectedModelOptions,
            selection.taskSelection
          )
        }
      }
      return scopeKey
    },
    [
      hasSelectionForScope,
      resolveRuntimeTaskModelSelection,
      resolveTask,
      setSelectionForScope,
      userId,
    ]
  )
  const setRuntimeTaskSelectedModel = useCallback(
    (address: RuntimeTaskAddress, model: UnifiedModel | null) => {
      const scope = ensureTaskSelection(address)
      if (scope) setSelectedModelForScope(scope, model)
    },
    [ensureTaskSelection, setSelectedModelForScope]
  )
  const setRuntimeTaskSelectedModelAndOptions = useCallback(
    (address: RuntimeTaskAddress, model: UnifiedModel, options: ModelOptions) => {
      const scope = ensureTaskSelection(address)
      if (scope) setSelectedModelAndOptionsForScope(scope, model, options)
    },
    [ensureTaskSelection, setSelectedModelAndOptionsForScope]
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
