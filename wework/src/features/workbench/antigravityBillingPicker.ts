import { useMemo, useState } from 'react'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import {
  findModelForSelection,
  providerExecutionToolId,
  providerModelCatalogName,
  providerModelIdentityOptions,
  unqualifiedExecutionToolId,
} from '@wegent/chat-core/runtime-model-selection'
import type { ConversationExecutionTool } from '@/providers'
import type {
  ModelOptions,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/api'
import { mergeRuntimeTaskHandles } from './workbenchRuntimeHelpers'
import type { RuntimeTaskModelSelectionControls } from './workbenchContextTypes'

const subscription = providerExecutionToolId('antigravity')
const appKey = providerExecutionToolId('antigravity_app')

export function followsAntigravityBilling(
  id: string | undefined,
  address: RuntimeTaskAddress | null | undefined,
  handle = address?.runtimeHandle,
  model?: UnifiedModel | null,
  options?: ModelOptions
) {
  if (id !== subscription && id !== appKey) return false
  if (!address || address.projectSession || address.issueExecution || !handle) return false
  // A removed gateway model may survive only in the saved task options.
  if (
    handle.providerRevision === 'antigravity-wework-v1' ||
    model?.config?.weworkAntigravityModel ||
    options?.weworkAntigravityModel
  )
    return false
  return personalSession(address, handle)
}

function personalSession(address: RuntimeTaskAddress, handle: Record<string, unknown>) {
  if (address.projectSession || address.issueExecution) return false
  const request = handle.executionRequest as Record<string, unknown> | undefined
  const origin = handle.origin ?? request?.origin
  if (origin && (typeof origin !== 'object' || Object.keys(origin).length)) return false
  return ![
    'cloudProjectId',
    'cloud_project_id',
    'wegentTeam',
    'standInDelegation',
    'standInSchedule',
    'personalPipeline',
    'taskPermissions',
  ].some(key => handle[key] != null || request?.[key] != null)
}

export function canForkNativeSession(source: RuntimeTaskAddress, handle = source.runtimeHandle) {
  const owner = handle?.providerInstanceId
  if (!handle || typeof owner !== 'string') return false
  const session = handle.executorSession as
    | { canFork?: boolean; bound?: boolean; sessionId?: string }
    | undefined
  if (session?.canFork !== undefined)
    return session.canFork === true && personalSession(source, handle)
  // Preserve the original side-chat policy only for a bound session with
  // unknown capabilities. The executor negotiates fork before opening it.
  return (
    Boolean(session?.bound || session?.sessionId) &&
    followsAntigravityBilling(providerExecutionToolId(owner), source, handle)
  )
}

// Before a side chat has an address, its first turn must use the source
// instance. A draft model choice belongs to the side chat alone.
export function nativeSessionSideDraft(
  source: RuntimeTaskAddress,
  task: RuntimeTaskSummary | null,
  resolve: (
    source: RuntimeTaskAddress,
    task: RuntimeTaskSummary | null
  ) => RuntimeTaskModelSelectionControls
) {
  const handle = mergeRuntimeTaskHandles(source.runtimeHandle, task?.runtimeHandle)
  const owner = handle?.providerInstanceId
  if (typeof owner !== 'string') return null
  const tool = providerExecutionToolId(owner)
  if (!canForkNativeSession(source, handle)) return null
  const selection = resolve(source, task)
  if (
    selection.fixedModelName ||
    selection.selectedModel?.config?.weworkAntigravityModel ||
    selection.taskSelection?.options?.weworkAntigravityModel
  )
    return null
  return { source, handle, tool, selection }
}

// Each immutable native catalog has exactly one opposite Antigravity binding.
// Keep native choices and labels from the paying account, but send the original
// provider identity so picking an effort cannot replace the conversation.
const remapped = new WeakMap<UnifiedModel[], UnifiedModel[]>()
function bindModel(model: UnifiedModel, provider: string) {
  const native = model.config?.nativeModelId
  if (typeof native !== 'string' || model.config?.weworkAntigravityModel) return null
  if (model.config?.providerInstanceId === provider) return model
  const ui = model.config?.ui as Record<string, unknown> | undefined
  return {
    ...model,
    name: providerModelCatalogName(provider, native),
    runtime: { ...model.runtime, provider },
    config: {
      ...model.config,
      providerInstanceId: provider,
      ui: { ...ui, family: 'harness-provider:' + provider },
    },
  }
}

function boundModels(active: ConversationExecutionTool, provider: string) {
  const cached = remapped.get(active.models)
  if (cached) return cached
  const models: UnifiedModel[] = []
  for (const item of active.models) {
    const model = bindModel(item, provider)
    if (model) models.push(model)
  }
  remapped.set(active.models, models)
  return models
}

// Use the indexed native catalog both for rendering and for the final send.
// A missing native variant must be explicitly reselected, never downgraded.
export function billingModel(
  catalog: UnifiedModel[],
  useAppKey: boolean,
  provider: string,
  model: UnifiedModel | null,
  options: ModelOptions
) {
  if (!model) return null
  const identity = providerModelIdentityOptions(model, options)
  if (identity.providerInstanceId !== provider || !identity.nativeModelId) return null
  const target = useAppKey ? 'antigravity_app' : 'antigravity'
  const current = findModelForSelection(catalog, {
    modelName: providerModelCatalogName(target, identity.nativeModelId),
    modelType: model.type,
    options: { ...identity, providerInstanceId: target },
  })
  return current && !current.compatibilityDisabled ? bindModel(current, provider) : null
}

interface Picker extends Pick<ProjectChatControls, 'activeModelSelection'> {
  models: UnifiedModel[]
  selectedModel: UnifiedModel | null
  selectedModelOptions: ModelOptions
  setSelectedModelOption: (id: string, value: string) => void
  setSelectedModelAndOptions?: (model: UnifiedModel, options: ModelOptions) => void
}

// A tab returns to the original session, but its availability follows the same
// account as the model list, even while a different handoff target is pending.
export function antigravityMenuToolId(
  tools: ReadonlyMap<string, ConversationExecutionTool>,
  bound: string | undefined,
  address: RuntimeTaskAddress | null | undefined,
  handle: RuntimeTaskAddress['runtimeHandle'],
  controls: Pick<Picker, 'selectedModel' | 'activeModelSelection' | 'selectedModelOptions'>,
  useAppKey = tools.get(appKey)?.use_for_new_chats
) {
  if (
    useAppKey === undefined ||
    !followsAntigravityBilling(
      bound,
      address,
      handle,
      controls.selectedModel,
      controls.activeModelSelection?.options ?? controls.selectedModelOptions
    )
  )
    return bound
  return useAppKey ? appKey : subscription
}

export function withAntigravityBilling<T extends Picker>(
  controls: T,
  tools: ReadonlyMap<string, ConversationExecutionTool>,
  bound: string | undefined,
  address: RuntimeTaskAddress | null | undefined,
  handle = address?.runtimeHandle,
  catalog?: UnifiedModel[],
  open = true,
  useAppKey = tools.get(appKey)?.use_for_new_chats,
  billingReady = true
): T {
  if (
    !bound ||
    !followsAntigravityBilling(
      bound,
      address,
      handle,
      controls.selectedModel,
      controls.activeModelSelection?.options ?? controls.selectedModelOptions
    )
  )
    return controls
  if (useAppKey === undefined)
    return billingReady ? controls : { ...controls, isModelSelectionReady: false }
  const active = tools.get(useAppKey ? appKey : subscription)
  if (!active) return { ...controls, isModelSelectionReady: false }
  const original = active.id === bound
  const provider = unqualifiedExecutionToolId(bound)
  const models = !open ? controls.models : original ? active.models : boundModels(active, provider)
  const resolve = (model: UnifiedModel | null, options: ModelOptions) =>
    billingModel(catalog ?? active.models, useAppKey, provider, model, options)
  const selectedModel = resolve(controls.selectedModel, controls.selectedModelOptions)
  const select = controls.setSelectedModelAndOptions
  const selectVariant = (model: UnifiedModel, options: ModelOptions) => {
    const variant = resolve(model, options)
    if (variant) select?.(variant, options)
  }
  return {
    ...controls,
    models,
    selectedModel,
    isModelSelectionReady: billingReady && Boolean(selectedModel),
    setSelectedModelAndOptions: select ? selectVariant : undefined,
    setSelectedModelOption(id: string, value: string) {
      if (id === 'reasoning' && selectedModel && select) {
        selectVariant(selectedModel, { ...controls.selectedModelOptions, reasoning: value })
        return
      }
      controls.setSelectedModelOption(id, value)
    },
  }
}

export function useAntigravityBillingPicker<
  T extends Picker & Pick<ProjectChatControls, 'onModelSelectorOpenChange'>,
>(
  controls: T,
  tools: ReadonlyMap<string, ConversationExecutionTool>,
  bound: string | undefined,
  address: RuntimeTaskAddress | null | undefined,
  handle: RuntimeTaskAddress['runtimeHandle'],
  catalog: UnifiedModel[],
  useAppKey = tools.get(appKey)?.use_for_new_chats,
  billingReady = true
): T {
  const [menu, setMenu] = useState<{ open: boolean; lastTool?: string }>({ open: false })
  return useMemo(() => {
    const resolved = withAntigravityBilling(
      controls,
      tools,
      bound,
      address,
      handle,
      catalog,
      menu.open,
      useAppKey,
      billingReady
    )
    if (resolved === controls) return controls
    // Reuse the grouping while closed only when it belongs to this catalog.
    const last =
      !menu.open && menu.lastTool && menu.lastTool !== bound ? tools.get(menu.lastTool) : undefined
    const models = (last && remapped.get(last.models)) ?? resolved.models
    const onModelSelectorOpenChange: ProjectChatControls['onModelSelectorOpenChange'] = (
      next,
      reason
    ) => {
      setMenu({ open: next, lastTool: useAppKey ? appKey : subscription })
      controls.onModelSelectorOpenChange?.(next, reason)
    }
    return { ...resolved, models, onModelSelectorOpenChange }
  }, [controls, tools, bound, address, handle, catalog, menu, useAppKey, billingReady])
}
