import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import {
  conversationProviderEvents,
  matchesProviderDevice,
  notifyProviderModelsChanged,
  readProviderInventory,
  type ConversationProviderChange as ProviderChange,
} from '@/features/model-settings/localModelSettings'
import type { StandInExecutorApi } from '@/api/standIn'
import { createInstallationCheck } from '@/lib/local-harness'
import {
  conversationExecutionTool,
  conversationExecutionToolLabel,
  conversationExecutionTools,
  conversationPickerIds,
  modelForNewChatToolSwitch,
  type ConversationExecutionTool,
  type ConversationToolInstance,
} from '@/features/workbench/runtimeModelSelection'
import type { UnifiedModel } from '@/types/api'

const EMPTY_MODELS: UnifiedModel[] = []
const EMPTY_TOOLS: ConversationExecutionTool[] = []
const EMPTY_TOOL_INDEX = new Map<string, ConversationExecutionTool>()

type ReadCatalog = StandInExecutorApi['catalog']

// Panes share an immutable provider list per device snapshot, including lists
// without App Key support. A refresh replaces the list and its index together.
const inventoryIndexes = new WeakMap<
  ConversationToolInstance[],
  { appIndex: number; installations: Map<string, number> }
>()

function indexInventory(instances: ConversationToolInstance[]) {
  const cached = inventoryIndexes.get(instances)
  if (cached) return cached
  const installations = new Map<string, number>()
  let appIndex = -1
  instances.forEach((instance, index) => {
    if (instance.id === 'antigravity_app') appIndex = index
    if (instance.runtime !== 'acp' || instance.managed_model_available !== undefined) {
      installations.set(instance.id, index)
    }
  })
  const indexed = { appIndex, installations }
  inventoryIndexes.set(instances, indexed)
  return indexed
}

export interface AntigravityBillingState {
  known: boolean
  useAppKey: boolean
}

// An absent inventory cannot tell whether the chosen billing mode still matches.
// A loaded inventory without an App Key entry means subscription billing.
export function deviceAntigravityBilling(
  instances: ConversationToolInstance[] | undefined
): AntigravityBillingState {
  if (!instances) return { known: false, useAppKey: false }
  return {
    known: true,
    useAppKey: instances[indexInventory(instances).appIndex]?.use_for_new_chats === true,
  }
}

function inventory(instances: ConversationToolInstance[], failed = false) {
  const { appIndex, installations } = indexInventory(instances)
  return {
    instances,
    failed,
    installations,
    appIndex,
    useAppKey: instances[appIndex]?.use_for_new_chats,
    billingPending: false,
  }
}

type Inventory = ReturnType<typeof inventory>

function createToolCatalog(deviceId: string | null | undefined, read: ReadCatalog | undefined) {
  const processed = new WeakSet<ProviderChange>()
  let change: { event: ProviderChange; previous?: Inventory } | undefined
  let billingBase: Inventory | undefined
  const resource = createAsyncResource(
    'workbench/conversation-tool-catalog',
    async () => {
      const { event, previous } = change ?? {}
      change = undefined
      billingBase = event?.detail.billingOnly ? previous : undefined
      if (!deviceId || !read) return inventory([])
      if (event?.detail.inventory) {
        const instances = await event.detail.inventory
        if (instances) return inventory(instances)
      }
      if (event?.detail.billingOnly && previous) {
        const billing = await readProviderInventory(event, read, deviceId)
        if (typeof billing.antigravity_app_key !== 'boolean')
          throw new Error('Antigravity billing unavailable')
        return {
          ...previous,
          useAppKey: billing.antigravity_app_key,
          billingPending: false,
        }
      }
      const catalog = await readProviderInventory(
        event?.detail.billingOnly ? undefined : event,
        read,
        deviceId
      )
      return inventory(
        catalog.provider_instances ?? [],
        catalog.errors?.includes('acp_provider_store_unavailable') === true
      )
    },
    { refreshOnSubscribe: true }
  )
  return {
    ...resource,
    refreshInstallations: createInstallationCheck(async () => {
      const snapshot = resource.getSnapshot()
      const data = snapshot.data
      if (
        !read ||
        !deviceId ||
        !resource.hasSubscribers() ||
        snapshot.status !== 'ready' ||
        !data ||
        data.failed
      )
        return
      try {
        const { installations } = await read(deviceId, {
          inventoryOnly: true,
          installationsOnly: true,
        })
        if (!installations || resource.getSnapshot() !== snapshot || !resource.hasSubscribers())
          return
        let updated: ConversationToolInstance[] | undefined
        let modelsChanged = false
        for (const [id, index] of data.installations) {
          const instance = data.instances[index]
          const key = instance.runtime === 'acp' ? 'managed_model_available' : 'available'
          const installed = installations[id]
          if (typeof installed !== 'boolean' || installed === instance[key]) continue
          updated ??= data.instances.slice()
          updated[index] = { ...instance, [key]: installed }
          if (key === 'available') modelsChanged = true
        }
        // Preserve the verified billing mode, including a more recent billing-only update.
        if (updated) resource.update(() => ({ ...data, instances: updated }))
        if (modelsChanged) notifyProviderModelsChanged(deviceId)
      } catch (error) {
        console.warn('Could not refresh installed execution tools', error)
      }
    }),
    refreshProviders(event: ProviderChange) {
      const { deviceId: local, useAppKey } = event.detail
      if (!matchesProviderDevice(deviceId, local) || processed.has(event)) return
      processed.add(event)
      const snapshot = resource.getSnapshot()
      const previous =
        snapshot.status === 'ready' &&
        snapshot.data &&
        !snapshot.data.failed &&
        snapshot.data.appIndex >= 0
          ? snapshot.data
          : snapshot.status === 'loading'
            ? billingBase
            : undefined
      if (useAppKey !== undefined && previous) {
        resource.update(() => ({ ...previous, useAppKey, billingPending: false }))
        return
      }
      change = { event, previous }
      if (previous) {
        // Keep the last inventory visible while billing eligibility is reread.
        // Pending billing is not execution-ready until the new value settles.
        resource.update(data => (data ? { ...data, billingPending: true } : data))
      } else {
        resource.update(() => undefined)
      }
      void resource.reload()
    },
  }
}

// Share one live inventory per executor. Drop it when the last pane leaves,
// since an inactive device can miss a settings notification.
type ToolCatalog = ReturnType<typeof createToolCatalog>
const liveCatalogs = new WeakMap<ReadCatalog, Map<string, ToolCatalog>>()

// An active catalog must confirm billing before a bound conversation can send.
// A successful read without an App Key descriptor confirms subscription billing.
function catalogBilling(snapshot: ReturnType<ToolCatalog['getSnapshot']> | undefined) {
  const data = snapshot?.status === 'ready' ? snapshot.data : undefined
  return !data || data.failed || data.billingPending ? null : data.useAppKey === true
}

export function currentAntigravityBilling(
  read: ReadCatalog | undefined,
  device: string
): AntigravityBillingState {
  const mode = catalogBilling(read ? liveCatalogs.get(read)?.get(device)?.getSnapshot() : undefined)
  return { known: mode !== null, useAppKey: mode === true }
}

function catalogForPane(device: string | null | undefined, read: ReadCatalog | undefined) {
  let resource = createToolCatalog(device, read)
  if (!device || !read) return resource
  return {
    getSnapshot: () => resource.getSnapshot(),
    reload: () => resource.reload(),
    refreshInstallations: () => resource.refreshInstallations(),
    refreshProviders: (event: ProviderChange) => resource.refreshProviders(event),
    subscribe(listener: () => void) {
      let devices = liveCatalogs.get(read)
      if (!devices) liveCatalogs.set(read, (devices = new Map()))
      resource = devices.get(device) ?? resource
      devices.set(device, resource)
      const unsubscribe = resource.subscribe(listener)
      return () => {
        unsubscribe()
        if (!resource.hasSubscribers() && devices.get(device) === resource) devices.delete(device)
      }
    },
  }
}

export interface ConversationToolCatalogState {
  instances: ConversationToolInstance[] | undefined
  useAppKey: boolean | undefined
  billingReady: boolean
  failed: boolean
  reload: () => void
  refreshInventory: (() => void) | undefined
}

export function useConversationToolCatalog(
  deviceId: string | null | undefined,
  readCatalog: StandInExecutorApi['catalog'] | undefined,
  enabled: boolean,
  forNewChat = true
): ConversationToolCatalogState {
  // A hidden pane can miss a billing change. Reopen without its old inventory.
  const resource = useMemo(
    () => catalogForPane(enabled ? deviceId : null, readCatalog),
    [enabled, deviceId, readCatalog]
  )
  const snapshot = useSyncExternalStore(
    enabled ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot
  )
  const reload = useCallback(() => {
    void resource.reload()
  }, [resource])
  const failed = snapshot.status === 'error' || snapshot.data?.failed === true
  const refreshInventory = useCallback(() => {
    if (failed) reload()
    else void resource.refreshInstallations()
  }, [failed, reload, resource])
  useDOMEvent<ProviderChange>(conversationProviderEvents, 'change', resource.refreshProviders, {
    enabled,
  })
  // Bound panes keep both tools indexed. Only a new chat needs a merged picker.
  const instances = useMemo(() => {
    const data = snapshot.data
    if (!data || !forNewChat || data.appIndex < 0) return data?.instances
    const app = data.instances[data.appIndex]
    if (app.use_for_new_chats === data.useAppKey) return data.instances
    const updated = data.instances.slice()
    updated[data.appIndex] = { ...app, use_for_new_chats: data.useAppKey }
    return updated
  }, [snapshot.data, forNewChat])
  const localBilling = enabled && deviceId && readCatalog ? catalogBilling(snapshot) : undefined
  return {
    instances,
    // Retain the last displayed mode while a refresh blocks sending.
    useAppKey: localBilling === null ? snapshot.data?.useAppKey : localBilling,
    billingReady: localBilling !== null,
    failed,
    reload,
    refreshInventory: enabled && snapshot.status !== 'loading' ? refreshInventory : undefined,
  }
}

export interface UseConversationToolSelectionOptions {
  enabled: boolean
  catalogEnabled: boolean
  localDevice: boolean
  canSwitchTools: boolean
  scopeKey: string
  ownershipKey: string
  deviceId: string | null | undefined
  readCatalog: StandInExecutorApi['catalog'] | undefined
  providerInstances?: ConversationToolInstance[]
  models: UnifiedModel[]
  selectedModel: UnifiedModel | null
  boundToolId?: string
  fallbackSelectedModel?: UnifiedModel | null
  onSelectModel: (model: UnifiedModel | null) => void
}

export interface ConversationToolSelectionResult {
  toolIndex: ReadonlyMap<string, ConversationExecutionTool>
  useAppKey: boolean | undefined
  billingReady: boolean
  conversationTools: ConversationExecutionTool[]
  conversationTool: ConversationExecutionTool | undefined
  selectedToolId: string | undefined
  conversationToolLabel: string | undefined
  unavailableDraftTool: boolean
  requiresToolSelection: boolean
  showToolRequiredModelOverride: boolean
  catalogError: boolean
  retryCatalog: () => void
  models: UnifiedModel[]
  selectedModel: UnifiedModel | null
  chooseConversationTool: (tool: ConversationExecutionTool) => void
  setToolMenuOpen: (open: boolean) => void
}

export function useConversationToolSelection({
  enabled,
  catalogEnabled,
  localDevice,
  canSwitchTools,
  scopeKey,
  ownershipKey,
  deviceId,
  readCatalog,
  providerInstances,
  models,
  selectedModel,
  boundToolId,
  fallbackSelectedModel = null,
  onSelectModel,
}: UseConversationToolSelectionOptions): ConversationToolSelectionResult {
  const [toolChoice, setToolChoice] = useState<{ scope: string; id: string } | null>(null)
  const [toolMenuOpen, setToolMenuOpen] = useState(false)
  const modelTool = conversationExecutionTool(selectedModel)
  const draftToolId =
    canSwitchTools && toolChoice?.scope === scopeKey ? toolChoice.id : modelTool?.id
  const catalog = useConversationToolCatalog(
    deviceId,
    readCatalog,
    enabled && providerInstances === undefined && (catalogEnabled || toolMenuOpen),
    canSwitchTools
  )
  const effectiveInstances = providerInstances ?? catalog.instances
  const { toolIndex, conversationTools, hasSelectableTools } = useMemo(() => {
    if (!enabled) {
      return {
        toolIndex: EMPTY_TOOL_INDEX,
        conversationTools: EMPTY_TOOLS,
        hasSelectableTools: false,
      }
    }
    const tools = conversationExecutionTools(models, effectiveInstances ?? [], canSwitchTools)
    const list = [...tools.values()]
    let hasSelectable = false
    if (canSwitchTools) {
      for (const tool of list) {
        if (tool.preferredModel) {
          hasSelectable = true
          break
        }
      }
    }
    return { toolIndex: tools, conversationTools: list, hasSelectableTools: hasSelectable }
  }, [enabled, models, effectiveInstances, canSwitchTools])
  const {
    selectedToolId: pickerId,
    modelToolId,
    unavailable,
  } = conversationPickerIds(
    toolIndex,
    draftToolId,
    selectedModel,
    modelTool?.id,
    canSwitchTools && !boundToolId
  )
  const selectedToolId = boundToolId ?? pickerId
  const conversationTool = selectedToolId ? toolIndex.get(selectedToolId) : undefined
  const unavailableDraftTool = Boolean(
    enabled &&
    canSwitchTools &&
    selectedToolId &&
    (unavailable || !conversationTool || conversationTool.available === false)
  )
  const requiresToolSelection = Boolean(
    enabled && canSwitchTools && (!selectedToolId || unavailableDraftTool)
  )
  const showToolRequiredModelOverride = Boolean(requiresToolSelection && hasSelectableTools)
  const conversationToolLabel = unavailableDraftTool
    ? undefined
    : conversationExecutionToolLabel(selectedToolId, conversationTool, modelTool)
  const filterActive = enabled && Boolean(selectedToolId)
  const filteredModels = filterActive
    ? unavailableDraftTool
      ? EMPTY_MODELS
      : (conversationTool?.models ?? EMPTY_MODELS)
    : models
  const filteredSelectedModel = filterActive
    ? unavailableDraftTool
      ? null
      : modelToolId === selectedToolId
        ? selectedModel
        : fallbackSelectedModel
    : selectedModel

  const chooseConversationTool = useCallback(
    (tool: ConversationExecutionTool) => {
      setToolChoice({ scope: scopeKey, id: tool.id })
      if (tool.id !== modelToolId && tool.preferredModel) {
        onSelectModel(modelForNewChatToolSwitch(ownershipKey, selectedModel, tool, modelToolId))
      }
    },
    [modelToolId, onSelectModel, ownershipKey, scopeKey, selectedModel]
  )
  const { refreshInventory, failed } = catalog
  const handleToolMenuOpenChange = useCallback(
    (open: boolean) => {
      setToolMenuOpen(open)
      if (open && (localDevice || failed)) refreshInventory?.()
    },
    [failed, localDevice, refreshInventory]
  )

  return {
    conversationTools,
    useAppKey: catalog.useAppKey,
    billingReady: catalog.billingReady,
    conversationTool,
    selectedToolId,
    conversationToolLabel,
    unavailableDraftTool,
    requiresToolSelection,
    showToolRequiredModelOverride,
    catalogError: catalog.failed,
    retryCatalog: catalog.reload,
    models: filteredModels,
    selectedModel: filteredSelectedModel,
    toolIndex,
    chooseConversationTool,
    setToolMenuOpen: handleToolMenuOpenChange,
  }
}
