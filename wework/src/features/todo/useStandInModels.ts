import { raceWithTimeout } from '@/lib/promise-timeout'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { useMemo, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { getCloudModelUpstreamApiFormat } from '@wegent/chat-core/model-execution'
import {
  findModelForSelection,
  restoreProviderModelAlias,
} from '@wegent/chat-core/runtime-model-selection'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import {
  conversationRunnerModels,
  runnerModelCatalog,
  runnerModelKey,
  type RunnerModel,
  type RunnerModelCatalogEntry,
  type RunnerModelIdentity,
  type WorkspaceStandInSettings,
} from '@wegent/collaboration'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import type { ModelOptions, UnifiedModel } from '@/types/api'
import { modelSelectionKey } from '@wegent/collaboration/controls/model-ui'
import { modelSelectionIdentityOptions } from '@wegent/collaboration/controls/runtimeModelSelection'

type CatalogSource = 'native' | 'cloud'
interface SourceState {
  nativeModels?: RunnerModel[]
  valid: boolean
  pending: boolean
  error: string | null
  runtimes?: Set<RunnerModelIdentity['runtime']>
  cloudModels?: UnifiedModel[]
}
interface CatalogResult {
  nativeModels?: RunnerModel[]
  error?: unknown
  runtimes?: Set<RunnerModelIdentity['runtime']>
  cloudModels?: UnifiedModel[]
}
const emptySource = (): SourceState => ({ valid: false, pending: false, error: null })

function standInDisplayModel(models: UnifiedModel[], model: UnifiedModel) {
  if (model.runtime?.family !== 'acp') return model
  return (
    findModelForSelection(models, {
      modelName: model.name,
      modelType: model.type,
      options: modelSelectionIdentityOptions(model),
    }) ?? model
  )
}

const cloudSourcePriority = { user: 0, group: 1, public: 2, runtime: 3 }
const cloudProtocolPriority = {
  'openai-responses': 0,
  'openai-chat-completions': 1,
  'anthropic-messages': 2,
}

function preferredCloudModel(entries: RunnerModelCatalogEntry[]): RunnerModelIdentity | null {
  let choice: RunnerModelIdentity | null = null
  let best = Infinity
  for (const entry of entries) {
    const protocol = getCloudModelUpstreamApiFormat(entry.model)
    if (!protocol) continue
    const rank = cloudSourcePriority[entry.model.type] * 3 + cloudProtocolPriority[protocol]
    if (rank < best) {
      best = rank
      choice = entry.identity
    }
  }
  return choice
}

function isAuthorizationFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { status, code } = error as { status?: unknown; code?: unknown }
  return (
    status === 401 ||
    status === 403 ||
    (typeof code === 'string' &&
      ['authentication_required', 'permission_denied', 'http_401', 'http_403'].includes(code))
  )
}

function publishedSource(previous: SourceState, result: CatalogResult): SourceState {
  const baseline = isAuthorizationFailure(result.error) ? emptySource() : previous
  const nativeModels = result.error && baseline.valid ? baseline.nativeModels : undefined
  return {
    nativeModels:
      nativeModels && result.nativeModels?.length
        ? [
            ...new Map(
              [...nativeModels, ...result.nativeModels].map(model => [runnerModelKey(model), model])
            ).values(),
          ]
        : (nativeModels ?? result.nativeModels),
    valid: !result.error || baseline.valid || Boolean(result.nativeModels?.length),
    pending: false,
    runtimes: result.runtimes ?? baseline.runtimes,
    cloudModels: result.cloudModels ?? baseline.cloudModels,
    error: result.error ? getStandInErrorMessage(result.error) : null,
  }
}

/** A device catalog owns its independent native and cloud source revisions. */
function createStandInModelCatalog(
  services: WorkbenchServices | undefined,
  deviceId: string | undefined,
  loadCodexInitially: boolean
) {
  let includeCodex = loadCodexInitially
  let snapshot = { native: emptySource(), cloud: emptySource() }
  const listeners = new Set<() => void>()
  const revisions = { native: 0, cloud: 0 }
  let unsubscribe: (() => void) | undefined
  const publish = (source: CatalogSource, state: SourceState) => {
    snapshot = { ...snapshot, [source]: state }
    listeners.forEach(listener => listener())
  }
  const loadSource = async (
    source: CatalogSource,
    read: () => Promise<CatalogResult>,
    invalidate = false
  ) => {
    const revision = ++revisions[source]
    publish(source, {
      ...(invalidate ? emptySource() : snapshot[source]),
      pending: true,
      error: null,
    })
    let result: CatalogResult
    try {
      result = await raceWithTimeout(read(), 15_000, () =>
        Object.assign(new Error('Model catalog timed out'), { code: 'model_catalog_timeout' })
      )
    } catch (error) {
      result = { error }
    }
    if (listeners.size && revision === revisions[source]) {
      if (result.error) reportStandInError(`load_${source}_model_catalog`, result.error, deviceId)
      publish(source, publishedSource(snapshot[source], result))
    }
  }
  const loadNative = (invalidate = false) => {
    if (!listeners.size || !services?.standInApi || !deviceId) return
    void loadSource(
      'native',
      async () => {
        const response = await services.standInApi!.catalog(deviceId, { includeCodex })
        const reportedRuntimes =
          response.runtimes ??
          (response.models.length ? response.models.map(model => model.runtime) : undefined)
        const runtimes = reportedRuntimes && new Set(reportedRuntimes)
        const code = !runtimes?.size ? response.errors?.[0] : undefined
        return {
          nativeModels: response.models,
          runtimes,
          error: code ? { code } : undefined,
        }
      },
      invalidate
    )
  }
  const loadCloud = (forceRefresh = false) => {
    if (!services || !listeners.size) return
    if (forceRefresh) services.modelApi.refresh?.({ scope: 'cloud' })
    void loadSource('cloud', async () => ({
      cloudModels: (await services.modelApi.listModels({ cloudOnly: true, forceRefresh })).data,
    }))
  }
  return {
    getSnapshot: () => snapshot,
    invalidateNative: () => loadNative(true),
    refreshCloud: () => loadCloud(true),
    refresh() {
      loadNative()
      loadCloud(true)
    },
    openPicker(revalidateCloud: boolean) {
      includeCodex = true
      loadNative()
      if (snapshot.cloud.pending) return
      if (revalidateCloud || snapshot.cloud.error) loadCloud(true)
      else if (!snapshot.cloud.valid) loadCloud()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1 && services?.standInApi && deviceId) {
        unsubscribe = services.modelApi.subscribe?.(() => loadCloud())
        const initialRevision = revisions.native
        queueMicrotask(() => {
          if (!listeners.size) return
          if (revisions.native === initialRevision) loadNative()
          if (!snapshot.cloud.pending && !snapshot.cloud.valid) loadCloud()
        })
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          unsubscribe?.()
          unsubscribe = undefined
          revisions.native++
          revisions.cloud++
          // Retain display metadata, but revalidate identities on the next subscription.
          snapshot = {
            native: { ...snapshot.native, valid: false, pending: false },
            cloud: { ...snapshot.cloud, valid: false, pending: false },
          }
        }
      }
    },
  }
}

/** Model references remain device-scoped; credentials are resolved by the Executor. */
export function useStandInModels(
  services: WorkbenchServices | undefined,
  draft: WorkspaceStandInSettings,
  active = true,
  backgroundPurpose?: 'review' | 'learning'
) {
  const deviceId = draft.executionDeviceId
  const loadCodexInitially = !draft.model || draft.model.runtime === 'codex'
  const store = useMemo(
    () => createStandInModelCatalog(services, deviceId, loadCodexInitially),
    [services, deviceId, loadCodexInitially]
  )
  const catalog = useSyncExternalStore(
    active ? store.subscribe : subscribeIdleResource,
    store.getSnapshot,
    store.getSnapshot
  )
  useDOMEvent('window', LOCAL_MODEL_SETTINGS_CHANGED_EVENT, store.invalidateNative, {
    enabled: active,
  })
  const refresh = () => {
    if (active) store.refresh()
  }
  const readyCatalog = services?.standInApi && deviceId ? catalog : null
  const preferredRuntime = backgroundPurpose === 'review' ? 'codex' : draft.model?.runtime
  const runtimes = readyCatalog?.native.runtimes
  const cloudRuntime =
    (preferredRuntime === 'codex' || preferredRuntime === 'claude_code') &&
    (!runtimes || runtimes.has(preferredRuntime))
      ? preferredRuntime
      : !runtimes || runtimes.has('codex')
        ? 'codex'
        : backgroundPurpose !== 'review' && runtimes?.has('claude_code')
          ? 'claude_code'
          : undefined
  const reportedModels = readyCatalog?.native.nativeModels
  const nativeCatalog = useMemo(() => {
    const entries = runnerModelCatalog(
      reportedModels ?? [],
      [],
      backgroundPurpose ? 'codex' : undefined
    )
    const models = backgroundPurpose
      ? entries.map(entry => entry.model)
      : conversationRunnerModels(reportedModels ?? [])
    return { entries, models }
  }, [backgroundPurpose, reportedModels])
  const nativeValid = Boolean(readyCatalog?.native.valid)
  const cloudValid = Boolean(readyCatalog?.cloud.valid)
  const cloudModels = readyCatalog?.cloud.cloudModels
  const waitingForCloud =
    active && cloudRuntime === 'codex' && !!readyCatalog && !cloudValid && !readyCatalog.cloud.error
  const { models, byIdentity, bySelection, defaultIdentity } = useMemo(() => {
    const cloudEntries = cloudRuntime ? runnerModelCatalog([], cloudModels ?? [], cloudRuntime) : []
    const byIdentity = new Map<string, RunnerModelCatalogEntry>()
    const bySelection = new Map<string, RunnerModelCatalogEntry>()
    let defaultIdentity: RunnerModelIdentity | null = null
    let defaultCount = 0
    const add = (entries: RunnerModelCatalogEntry[], valid: boolean) => {
      for (const entry of entries) {
        if (!active || !valid) continue
        byIdentity.set(runnerModelKey(entry.identity), entry)
        if (entry.identity.runtime !== 'acp') bySelection.set(modelSelectionKey(entry.model), entry)
        const aliases = entry.model.config?.providerModelAliases
        if (entry.identity.runtime === 'acp' && Array.isArray(aliases)) {
          for (const nativeId of aliases) {
            if (typeof nativeId !== 'string') continue
            const identity = { ...entry.identity, model_id: nativeId }
            const key = runnerModelKey(identity)
            if (byIdentity.has(key)) continue
            const model = restoreProviderModelAlias(entry.model, nativeId, nativeId)
            const alias = { model, identity, isDefault: false }
            byIdentity.set(key, alias)
          }
        }
        if (entry.isDefault) {
          defaultIdentity = entry.identity
          defaultCount++
        }
      }
    }
    add(nativeCatalog.entries, nativeValid)
    add(cloudEntries, cloudValid)
    const preferred =
      active && cloudValid && cloudRuntime === 'codex' ? preferredCloudModel(cloudEntries) : null
    return {
      models: [...nativeCatalog.models, ...cloudEntries.map(entry => entry.model)],
      byIdentity,
      bySelection,
      defaultIdentity: waitingForCloud
        ? null
        : (preferred ?? (defaultCount === 1 ? defaultIdentity : null)),
    }
  }, [active, cloudModels, cloudRuntime, cloudValid, nativeCatalog, nativeValid, waitingForCloud])
  const identity = draft.model ?? defaultIdentity
  const selectedEntry = identity ? byIdentity.get(runnerModelKey(identity)) : undefined
  const selectedModel = useMemo(
    () =>
      identity
        ? selectedEntry
          ? standInDisplayModel(models, selectedEntry.model)
          : {
              name: identity.model_id,
              type: 'runtime' as const,
              displayName: identity.model_id,
              modelId: identity.model_id,
              runtime: { family: identity.runtime },
            }
        : null,
    [identity, models, selectedEntry]
  )
  const resolve = (model: UnifiedModel | null, options?: ModelOptions) => {
    if (!model) return null
    if (model.runtime?.family === 'acp') {
      const { providerInstanceId, nativeModelId } = modelSelectionIdentityOptions(model, options)
      if (!providerInstanceId || !nativeModelId) return null
      const key = runnerModelKey({
        runtime: 'acp',
        provider: providerInstanceId,
        model_id: nativeModelId,
      })
      return byIdentity.get(key)?.identity ?? null
    }
    return bySelection.get(modelSelectionKey(model))?.identity ?? null
  }
  const isSourceLoading = (source: CatalogSource) => {
    if (!active) return true
    const state = readyCatalog?.[source]
    const native = readyCatalog?.native
    const waitingForRunner = source === 'cloud' && native && !native.valid && !native.error
    return Boolean(
      services?.standInApi &&
      deviceId &&
      (!state || state.pending || (!state.valid && !state.error) || waitingForRunner)
    )
  }
  const isLoadingModel = (model: UnifiedModel | null) => {
    if (!active) return true
    if (!model && !draft.model && waitingForCloud) return true
    if (model && resolve(model)) return false
    const source: CatalogSource =
      model === selectedModel
        ? identity?.source === 'cloud'
          ? 'cloud'
          : 'native'
        : model?.type === 'runtime'
          ? 'native'
          : 'cloud'
    return isSourceLoading(source)
  }
  const errors = {
    native: readyCatalog?.native.error ?? null,
    cloud: readyCatalog?.cloud.error ?? null,
  }
  return {
    refresh,
    cloudCatalog: {
      models: cloudValid ? cloudModels : undefined,
      loading: Boolean(
        readyCatalog && (!cloudValid || readyCatalog.cloud.pending) && !errors.cloud
      ),
      error: errors.cloud,
      refresh: store.refreshCloud,
    },
    openPicker: (revalidateCloud = identity?.source === 'cloud') =>
      store.openPicker(revalidateCloud),
    loading: isLoadingModel(selectedModel),
    isLoadingModel,
    isSourceLoading,
    models,
    selectedModel,
    defaultIdentity,
    errors,
    error: [...new Set([errors.native, errors.cloud].filter(Boolean))].join('\n') || null,
    unavailable: Boolean(identity && readyCatalog && !selectedEntry),
    resolve,
    displayModel: (model: UnifiedModel) =>
      model.runtime?.family === 'acp'
        ? standInDisplayModel(models, model)
        : (bySelection.get(modelSelectionKey(model))?.model ?? model),
    getModelOptionId: (model: UnifiedModel) => {
      const identity = resolve(model)
      return identity ? runnerModelKey(identity) : model.name
    },
  }
}
