export * from '@wegent/collaboration/controls/runtimeModelSelection'

import {
  localHarnessModelOption,
  harnessOptionCatalog,
  type LocalHarnessModelOption,
} from '@/features/local-harness/localHarnessModels'
import { providerExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'
import { inferRuntimeName } from '@wegent/collaboration/controls/runtimeModelSelection'
import { isModelPickerDefault, modelSelectionKeyWithinTool } from '@/lib/model-ui'
import {
  findRuntimeProvider,
  getDefaultRuntimeProvider,
  getRuntimeProvider,
  getRuntimeProviderForModel,
  getRuntimeProviderForToolId,
  listRuntimeProviders,
  resolveRuntimeProviderExtension,
  type ConversationExecutionTool,
  type ConversationToolInstance,
  type ManagedProviderPreset,
} from '@/providers'
import {
  RUNTIME_PERMISSION_MODE_OPTION,
  runtimePermissionModeFromProfile,
} from '@wegent/chat-core/runtime-permission'
import type { ModelOptions, ModelSelectionConfig, UnifiedModel } from '@/types/api'

export type { ConversationExecutionTool, ConversationToolInstance }

// Restore persisted options before applying any new, explicit pane selection.
// Claude plan restricts the session even when the launcher itself needs full access.
export function restoreSessionPermissions(
  options: ModelOptions,
  profile: unknown,
  claudeMode: unknown
): ModelOptions {
  const mode = claudeMode === 'plan' ? 'read-only' : runtimePermissionModeFromProfile(profile)
  if (
    !mode ||
    (options[RUNTIME_PERMISSION_MODE_OPTION] === mode && !('permission_mode' in options))
  ) {
    return options
  }
  const restored: ModelOptions = { ...options, [RUNTIME_PERMISSION_MODE_OPTION]: mode }
  delete restored.permission_mode
  return restored
}

export function restoreSessionModelSelection(
  selection: ModelSelectionConfig | null,
  profile: unknown,
  claudeMode: unknown
): ModelSelectionConfig | null {
  if (!selection) return null
  const saved = selection.options ?? {}
  const options = restoreSessionPermissions(saved, profile, claudeMode)
  return options === saved ? selection : { ...selection, options }
}

export function supportsLocalTextGeneration(model: UnifiedModel): boolean {
  if (model.isActive === false || model.compatibilityDisabled) return false
  const provider = getRuntimeProviderForModel(model)
  if (provider?.capabilities.isInstanceBound) {
    return provider.modelPolicy.supportsLocalTextGeneration(model)
  }
  if (isCloudModelType(model.type)) return true
  return Boolean(provider?.modelPolicy.supportsLocalTextGeneration(model))
}

export function conversationExecutionToolLabel(
  selectedToolId: string | undefined,
  catalogTool: ConversationToolInstance | undefined,
  modelTool: ConversationToolInstance | null
): string | undefined {
  if (catalogTool) return catalogTool.label
  if (modelTool && modelTool.id === selectedToolId) return modelTool.label
  if (!selectedToolId) return undefined
  return getRuntimeProviderForToolId(selectedToolId)?.modelPolicy.formatToolLabel(selectedToolId)
}

export function conversationExecutionTool(
  model: UnifiedModel | null
): ConversationToolInstance | null {
  if (!model) return null
  const runtime = inferRuntimeName(model)
  return getRuntimeProvider(runtime).modelPolicy.resolveExecutionTool(model)
}

const subscriptionToolId = providerExecutionToolId('antigravity')
const appKeyToolId = providerExecutionToolId('antigravity_app')

export function isAntigravityTool(id: string | undefined) {
  return id === subscriptionToolId || id === appKeyToolId
}

// The model catalog is an immutable snapshot. Inventory and billing can
// change independently without rescanning the models in unrelated tools.
function indexToolModels(models: UnifiedModel[]) {
  const groups = new Map<
    string,
    {
      instance: ConversationToolInstance
      entries: { model: UnifiedModel; managed: boolean; key?: string }[]
      views: Map<
        string,
        Pick<ConversationExecutionTool, 'models' | 'preferredModel' | 'selectableModels'> & {
          hasManaged: boolean
        }
      >
    }
  >()
  const harnessOptions: LocalHarnessModelOption[] = []
  const harness = harnessOptionCatalog(harnessOptions)
  for (const model of models) {
    const option = localHarnessModelOption(model)
    if (option && !harness.byKey.has(option.key)) {
      harness.add(option)
      harnessOptions.push(option)
    }
    const instance = conversationExecutionTool(model)
    if (!instance) continue
    let group = groups.get(instance.id)
    if (!group) {
      group = { instance, entries: [], views: new Map() }
      groups.set(instance.id, group)
    }
    const managed = Boolean(
      getRuntimeProviderForModel(model)?.modelPolicy.isManagedToolModel?.(model)
    )
    if (instance.id === appKeyToolId) group.instance = instance
    const entry = { model, managed }
    group.entries.push(entry)
    // Model-interface routes keep their own execution credentials. They are
    // available under either Antigravity billing choice in a new chat.
    if (managed && instance.id === subscriptionToolId) {
      let app = groups.get(appKeyToolId)
      if (!app) {
        app = { instance: { ...instance, id: appKeyToolId }, entries: [], views: new Map() }
        groups.set(appKeyToolId, app)
      }
      app.entries.push(entry)
    }
  }
  return {
    groups,
    harness: { ...harness, options: harnessOptions },
  }
}

const modelsByTool = new WeakMap<UnifiedModel[], ReturnType<typeof indexToolModels>>()

function indexedToolModels(models: UnifiedModel[]) {
  let index = modelsByTool.get(models)
  if (!index) {
    index = indexToolModels(models)
    modelsByTool.set(models, index)
  }
  return index
}

export function harnessModelCatalog(models: UnifiedModel[]) {
  return indexedToolModels(models).harness
}

// Native tools report executable presence as availability. ACP reports sign-in separately.
export function installationField(instance: ConversationToolInstance) {
  if (instance.runtime !== 'acp') return 'available'
  return instance.managed_model_available !== undefined ? 'managed_model_available' : 'installed'
}

export function conversationExecutionTools(
  models: UnifiedModel[],
  instances: ConversationToolInstance[],
  forNewChat = false
) {
  const tools = new Map<string, ConversationExecutionTool>()
  for (const instance of instances) {
    const id = getRuntimeProvider(instance.runtime).modelPolicy.resolveToolIdForInstance(instance)
    // A saved catalog can outlive the executable. Installation and sign-in are independent.
    const installed = instance[installationField(instance)]
    const available = installed === false ? false : instance.available
    tools.set(id, {
      ...instance,
      installed,
      available,
      id,
      providerAvailable: available,
      models: [],
      preferredModel: null,
    })
  }
  // Resolve billing from this device's inventory, never from a cached model.
  // Bound conversations still need both identities for restoration.
  const subscription = tools.get(subscriptionToolId)
  const appKey = tools.get(appKeyToolId)
  const active = appKey?.use_for_new_chats ? appKey : subscription
  if (forNewChat) {
    tools.delete(active === appKey ? subscriptionToolId : appKeyToolId)
    if (active) active.label = subscription?.label ?? 'Antigravity'
    if (active && active === appKey) {
      active.managed_model_available = subscription?.managed_model_available
      active.installed = subscription?.installed ?? active.installed
      if (active.installed === false) {
        active.providerAvailable = false
        active.available = false
      }
    }
  }
  const { groups } = indexedToolModels(models)
  for (const [id, group] of groups) {
    const tool = tools.get(id)
    if (!tool && forNewChat && isAntigravityTool(id)) continue
    const managedAvailable =
      tool?.managed_model_available === true && (forNewChat || id !== appKeyToolId)
    const available = tool?.available !== false
    const key = String(forNewChat) + '/' + available + '/' + managedAvailable
    let view = group.views.get(key)
    if (!view) {
      view = { models: [], preferredModel: null, hasManaged: false }
      for (const entry of group.entries) {
        const { model, managed } = entry
        if (managed && !managedAvailable) continue
        if (id === appKeyToolId && forNewChat && !available && !managed) continue
        if (managed) view.hasManaged = true
        view.models.push(model)
        if ((!available && !managed) || model.compatibilityDisabled) continue
        // Billing identities may stay separate while other tools still offer handoff targets.
        if (model.isActive === false) continue
        view.selectableModels ??= new Map()
        entry.key ??= modelSelectionKeyWithinTool(model)
        view.selectableModels.set(entry.key, model)
        if (!view.preferredModel || isModelPickerDefault(model)) view.preferredModel = model
      }
      group.views.set(key, view)
    }
    if (!tool && !view.models.length) continue
    const { hasManaged, ...fields } = view
    tools.set(id, {
      ...(tool ?? group.instance),
      ...fields,
      ...(hasManaged && { available: true }),
    })
  }
  return tools
}

/** Only the picker shares a tool. Task creation keeps the model's real instance. */
export function conversationPickerIds(
  tools: ReadonlyMap<string, ConversationExecutionTool>,
  draftId: string | undefined,
  model: UnifiedModel | null,
  modelId: string | undefined,
  forNewChat: boolean
) {
  const unchanged = { selectedToolId: draftId, modelToolId: modelId, unavailable: false }
  if (!forNewChat || !draftId || !isAntigravityTool(draftId)) return unchanged
  const managed = modelId === subscriptionToolId && Boolean(model?.config?.weworkAntigravityModel)
  const id = managed ? (tools.has(appKeyToolId) ? appKeyToolId : subscriptionToolId) : draftId
  const tool = tools.get(id)
  if (managed && tool?.managed_model_available)
    return { selectedToolId: id, modelToolId: id, unavailable: false }
  if (managed || (id === modelId && tool?.providerAvailable === false)) {
    return { selectedToolId: id, modelToolId: undefined, unavailable: true }
  }
  return unchanged
}

export function conversationToolSetup(
  tools: ReadonlyMap<string, ConversationExecutionTool>,
  boundToolId?: string,
  inventoryReady = true
) {
  // Managed models can make Antigravity selectable without a signed-in account.
  const useAppKey = boundToolId === appKeyToolId || !tools.has(subscriptionToolId)
  const antigravity = tools.get(useAppKey ? appKeyToolId : subscriptionToolId)
  // An absent preset means "not configured" only after its device inventory has loaded.
  const presets = new Map<string, ManagedProviderPreset>()
  if (inventoryReady) {
    for (const preset of resolveRuntimeProviderExtension('instanceManagement').installedPresets) {
      if (!tools.get(preset.toolId)?.providerAvailable) presets.set(preset.toolId, preset)
    }
  }
  return {
    antigravity: antigravity?.providerAvailable === false,
    ...(useAppKey && antigravity?.providerAvailable === false ? { antigravityAppKey: true } : {}),
    presets,
    claudeCode: tools.get('claude_code')?.providerAvailable === false,
  }
}

export function modelForNewChatToolSwitch(
  ownershipKey: string,
  current: UnifiedModel | null,
  target: ConversationExecutionTool,
  sourceToolId: string | undefined
) {
  const storageKey = (id: string) => `wework.newChatModel.${ownershipKey}.${id}`
  // A managed model's execution instance can differ from its visible tool.
  if (current && sourceToolId && !current.compatibilityDisabled && current.isActive !== false) {
    try {
      globalThis.localStorage?.setItem(
        storageKey(sourceToolId),
        modelSelectionKeyWithinTool(current)
      )
    } catch {
      // A failed preference write must not block switching tools.
    }
  }
  try {
    const key = globalThis.localStorage?.getItem(storageKey(target.id))
    if (key) return target.selectableModels?.get(key) ?? target.preferredModel
  } catch {
    // Storage can be unavailable even when the catalog is ready.
  }
  return target.preferredModel
}

export function savedConversationProvider(
  activeSelection?: ModelSelectionConfig | null
): string | null {
  return getDefaultRuntimeProvider().modelPolicy.resolveSavedProvider?.(activeSelection) ?? null
}

function nonInstanceBoundProviderId(runtime: string | null | undefined) {
  const provider = findRuntimeProvider(runtime)
  return provider && !provider.capabilities.isInstanceBound ? provider.id : null
}

function modelNativeProviderId(model: UnifiedModel | null) {
  const provider = getRuntimeProviderForModel(model)
  return provider && !provider.capabilities.isInstanceBound ? provider.id : null
}

export function requiresNewConversationForModelSwitch(
  activeModel: UnifiedModel | null | undefined,
  targetModel: UnifiedModel | null,
  activeSelection?: ModelSelectionConfig | null,
  activeProviderId?: string | null,
  supportsModelProviderSwitch = false,
  activeRuntime?: string
): boolean {
  const context = {
    activeModel,
    targetModel,
    activeSelection,
    activeProviderId,
    supportsModelProviderSwitch,
    activeRuntime,
  }
  for (const provider of listRuntimeProviders()) {
    if (!provider.capabilities.isInstanceBound) continue
    const decision = provider.modelPolicy.requiresNewConversationForModelSwitch(context)
    if (decision !== null) return decision
  }
  // The task runtime is authoritative even when the saved model is absent from the catalog.
  const currentFamily = nonInstanceBoundProviderId(activeRuntime)
  const targetFamily = modelNativeProviderId(targetModel)
  if (currentFamily && targetFamily && currentFamily !== targetFamily) return true
  const owner = findRuntimeProvider(activeRuntime) ?? getDefaultRuntimeProvider()
  return owner.modelPolicy.requiresNewConversationForModelSwitch(context) ?? false
}
