import {
  findRuntimeProvider,
  getDefaultRuntimeProvider,
  getRuntimeProvider,
  listRuntimeProviders,
  resolveRuntimeProvider,
} from '@/providers'
import { raceWithTimeout } from '@/lib/promise-timeout'
import { getStandInErrorMessage, reportStandInError } from '@/lib/stand-in-error-message'
import { useMemo, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { getCloudModelUpstreamApiFormat } from '@wegent/chat-core/model-execution'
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
import {
  conversationProviderEvents,
  LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
  matchesProviderDevice,
  readProviderInventory,
  type ConversationProviderChange,
} from '@/features/model-settings/localModelSettings'
import type { ModelOptions, UnifiedModel } from '@/types/api'

type CatalogSource = 'native' | 'cloud'
interface SourceState {
  nativeModels?: RunnerModel[]
  useAppKey?: boolean
  billingPending?: boolean
  billingFailed?: boolean
  valid: boolean
  pending: boolean
  error: string | null
  runtimes?: Set<RunnerModelIdentity['runtime']>
  cloudModels?: UnifiedModel[]
}
interface CatalogResult {
  nativeModels?: RunnerModel[]
  useAppKey?: boolean
  billingError?: { code: string }
  error?: unknown
  runtimes?: Set<RunnerModelIdentity['runtime']>
  cloudModels?: UnifiedModel[]
}
const emptySource = (): SourceState => ({ valid: false, pending: false, error: null })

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

function isCatalogTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === 'model_catalog_timeout'
}

async function readCatalog(read: () => Promise<CatalogResult>): Promise<CatalogResult> {
  try {
    return await raceWithTimeout(read(), 15_000, () =>
      Object.assign(new Error('Model catalog timed out'), { code: 'model_catalog_timeout' })
    )
  } catch (error) {
    return { error }
  }
}

function publishedSource(previous: SourceState, result: CatalogResult): SourceState {
  const baseline = isAuthorizationFailure(result.error) ? emptySource() : previous
  const nativeModels = result.error && baseline.valid ? baseline.nativeModels : undefined
  const error = result.error ?? result.billingError
  return {
    useAppKey: result.useAppKey ?? baseline.useAppKey,
    billingFailed: Boolean(result.billingError || (previous.billingPending && result.error)),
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
    error: error ? getStandInErrorMessage(error) : null,
  }
}

/** A device catalog owns its independent native and cloud source revisions. */
function createStandInModelCatalog(
  services: WorkbenchServices | undefined,
  deviceId: string | undefined,
  loadDefaultNativeInitially: boolean,
  cloudOnly: boolean
) {
  let includeDefaultNative = loadDefaultNativeInitially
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
    invalidate: boolean | 'billing' = false
  ) => {
    const revision = ++revisions[source]
    const previous = snapshot[source]
    publish(source, {
      ...(invalidate === true ? emptySource() : previous),
      pending: invalidate !== 'billing',
      // A picker refresh supersedes the billing read, but cannot validate the old selection.
      billingPending: invalidate === 'billing' || previous.billingPending || previous.billingFailed,
      error: null,
    })
    let result = await readCatalog(read)
    // A stalled device read usually succeeds once the device is free again. Billing reads share
    // one request per provider event, so repeating them would only wait on the same request.
    if (
      source === 'native' &&
      invalidate !== 'billing' &&
      isCatalogTimeout(result.error) &&
      listeners.size &&
      revision === revisions[source]
    ) {
      result = await readCatalog(read)
    }
    if (listeners.size && revision === revisions[source]) {
      if (result.error) reportStandInError(`load_${source}_model_catalog`, result.error, deviceId)
      if (invalidate === 'billing' && result.error) {
        publish(source, {
          ...snapshot[source],
          billingPending: false,
          billingFailed: true,
          error: getStandInErrorMessage(result.error),
        })
      } else {
        publish(source, publishedSource(snapshot[source], result))
      }
    }
  }
  const loadNative = (invalidate = false) => {
    if (cloudOnly || !listeners.size || !services?.standInApi || !deviceId) return
    void loadSource(
      'native',
      async () => {
        const response = await services.standInApi!.catalog(deviceId, {
          includeCodex: includeDefaultNative,
        })
        const reportedRuntimes =
          response.runtimes ??
          (response.models.length ? response.models.map(model => model.runtime) : undefined)
        const runtimes = reportedRuntimes && new Set(reportedRuntimes)
        const code = !runtimes?.size ? response.errors?.[0] : undefined
        const app = response.provider_instances?.find(item => item.id === 'antigravity_app')
        // An absent App Key means subscription. An unreadable billing choice does not.
        const billingUnavailable =
          response.errors?.includes('acp_provider_store_unavailable') ||
          (snapshot.native.billingPending && !response.provider_instances) ||
          (app && typeof app.use_for_new_chats !== 'boolean')
        return {
          nativeModels: response.models,
          useAppKey: billingUnavailable ? undefined : app?.use_for_new_chats === true,
          billingError: billingUnavailable ? { code: 'acp_provider_store_unavailable' } : undefined,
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
    onProviderChange(event: ConversationProviderChange) {
      const { detail } = event
      if (!deviceId || !matchesProviderDevice(deviceId, detail.deviceId)) return
      const { native } = snapshot
      const read = services?.standInApi?.catalog
      if (read && detail.billingOnly && native.valid && !native.pending) {
        void loadSource(
          'native',
          async () => {
            const inventory = await readProviderInventory(event, read, deviceId)
            if (inventory.errors?.length) return { error: { code: inventory.errors[0] } }
            if (typeof inventory.antigravity_app_key !== 'boolean')
              return { error: { code: 'acp_provider_store_unavailable' } }
            return {
              nativeModels: native.nativeModels,
              runtimes: native.runtimes,
              useAppKey: inventory.antigravity_app_key,
            }
          },
          'billing'
        )
        return
      }
      if (detail.useAppKey === undefined || native.pending || !native.valid) {
        loadNative(true)
      } else if (
        native.billingPending ||
        native.billingFailed ||
        native.useAppKey !== detail.useAppKey
      ) {
        revisions.native++
        publish('native', {
          ...native,
          billingPending: false,
          billingFailed: false,
          error: native.billingFailed ? null : native.error,
          useAppKey: detail.useAppKey,
        })
      }
    },
    refreshCloud: () => loadCloud(true),
    refresh() {
      loadNative()
      loadCloud(true)
    },
    retry(errors: Record<CatalogSource, string | null>, missing?: CatalogSource) {
      if (!snapshot.native.pending && (missing === 'native' || errors.native)) loadNative()
      if (!snapshot.cloud.pending && (missing === 'cloud' || errors.cloud)) loadCloud(true)
    },
    openPicker(revalidateCloud: boolean) {
      includeDefaultNative = true
      loadNative()
      if (snapshot.cloud.pending) return
      if (revalidateCloud || snapshot.cloud.error) loadCloud(true)
      else if (!snapshot.cloud.valid) loadCloud()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1 && services && (cloudOnly || (services.standInApi && deviceId))) {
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
  backgroundPurpose?: 'review' | 'learning' | 'cloudOnly',
  boundProvider: string | null = null,
  /** Limits the catalog to the execution tool that the assistant cannot switch. */
  boundRuntime?: RunnerModelIdentity['runtime']
) {
  const cloudOnly = backgroundPurpose === 'cloudOnly'
  const deviceId = cloudOnly ? undefined : draft.executionDeviceId
  const loadDefaultNativeInitially =
    !draft.model ||
    resolveRuntimeProvider(draft.model.runtime).standInPolicy.loadNativeCatalogInitially
  const store = useMemo(
    () => createStandInModelCatalog(services, deviceId, loadDefaultNativeInitially, cloudOnly),
    [services, deviceId, loadDefaultNativeInitially, cloudOnly]
  )
  const catalog = useSyncExternalStore(
    active ? store.subscribe : subscribeIdleResource,
    store.getSnapshot,
    store.getSnapshot
  )
  useDOMEvent<ConversationProviderChange>(
    conversationProviderEvents,
    'change',
    store.onProviderChange,
    { enabled: active && !cloudOnly }
  )
  useDOMEvent<CustomEvent<{ providerDeviceId?: string }>>(
    'window',
    LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
    event => {
      // Provider changes already arrived through the device-scoped event.
      if (!event.detail?.providerDeviceId) store.invalidateNative()
    },
    { enabled: active && !cloudOnly }
  )
  const refresh = () => {
    if (active) store.refresh()
  }
  const readyCatalog = cloudOnly || (services?.standInApi && deviceId) ? catalog : null
  const defaultProvider = getDefaultRuntimeProvider()
  const defaultRuntimeId = defaultProvider.id
  const preferredRuntime =
    backgroundPurpose === 'review' ? defaultRuntimeId : (boundRuntime ?? draft.model?.runtime)
  const runtimes = readyCatalog?.native.runtimes
  const supportsPurposeCloud = (providerId: RunnerModelIdentity['runtime']) => {
    const caps = getRuntimeProvider(providerId).capabilities
    if (!caps.supportsCloudModels) return false
    if (backgroundPurpose === 'review') return caps.supportsBackgroundReview
    return true
  }
  const preferredProvider = findRuntimeProvider(preferredRuntime)
  const cloudRuntime =
    preferredProvider &&
    supportsPurposeCloud(preferredProvider.id) &&
    (!runtimes || runtimes.has(preferredProvider.id))
      ? preferredProvider.id
      : boundRuntime
        ? undefined
        : !runtimes || runtimes.has(defaultRuntimeId)
          ? defaultRuntimeId
          : listRuntimeProviders().find(
              provider => supportsPurposeCloud(provider.id) && runtimes?.has(provider.id)
            )?.id
  const reportedModels = readyCatalog?.native.nativeModels
  const useAppKey =
    boundProvider === 'antigravity_app' ||
    (boundProvider !== 'antigravity' && readyCatalog?.native.useAppKey === true)
  const nativeCatalog = useMemo(() => {
    const nativeModels = (reportedModels ?? []).filter(
      model => !boundRuntime || model.runtime === boundRuntime
    )
    const entries = runnerModelCatalog(
      nativeModels,
      [],
      backgroundPurpose ? defaultRuntimeId : undefined
    )
    const models = backgroundPurpose
      ? entries.map(entry => entry.model)
      : conversationRunnerModels(nativeModels)
    return { entries, models }
  }, [backgroundPurpose, boundRuntime, defaultRuntimeId, reportedModels])
  const nativeValid = Boolean(readyCatalog?.native.valid)
  const cloudValid = Boolean(readyCatalog?.cloud.valid)
  const cloudModels = readyCatalog?.cloud.cloudModels
  const cloudProvider = findRuntimeProvider(cloudRuntime)
  const waitingForCloud = Boolean(
    active &&
    cloudProvider?.modelPolicy.waitsForCloudCatalogDefault &&
    readyCatalog &&
    !cloudValid &&
    !readyCatalog.cloud.error
  )
  const { byIdentity, bySelection, view } = useMemo(() => {
    const cloudEntries = cloudRuntime ? runnerModelCatalog([], cloudModels ?? [], cloudRuntime) : []
    const byIdentity = new Map<string, RunnerModelCatalogEntry>()
    const bySelection = new Map<string, RunnerModelCatalogEntry>()
    const defaults: RunnerModelCatalogEntry[] = []
    const add = (entries: RunnerModelCatalogEntry[], valid: boolean) => {
      for (const entry of entries) {
        if (!active || !valid) continue
        byIdentity.set(runnerModelKey(entry.identity), entry)
        getRuntimeProvider(entry.identity.runtime).standInPolicy.indexCatalogEntry(entry, {
          byIdentity,
          bySelection,
          identityKey: runnerModelKey,
        })
        if (entry.isDefault) defaults.push(entry)
      }
    }
    add(nativeCatalog.entries, nativeValid)
    add(cloudEntries, cloudValid)
    const preferred =
      active && cloudValid && cloudProvider?.modelPolicy.waitsForCloudCatalogDefault
        ? preferredCloudModel(cloudEntries)
        : null
    // Both billing choices share the converted models and identity indexes.
    const all = [...nativeCatalog.models, ...cloudEntries.map(entry => entry.model)]
    const buildView = (hidden: string) => {
      const visible = (model: UnifiedModel) => model.config?.providerInstanceId !== hidden
      const candidates = defaults.filter(entry => visible(entry.model))
      return {
        models: all.filter(visible),
        defaultIdentity: waitingForCloud
          ? null
          : (preferred ?? (candidates.length === 1 ? candidates[0].identity : null)),
      }
    }
    const views = new Map<string, ReturnType<typeof buildView>>()
    const view = (hidden: string) => {
      const cached = views.get(hidden)
      if (cached) return cached
      const result = buildView(hidden)
      views.set(hidden, result)
      return result
    }
    return { byIdentity, bySelection, view }
  }, [
    active,
    cloudModels,
    cloudProvider,
    cloudRuntime,
    cloudValid,
    nativeCatalog,
    nativeValid,
    waitingForCloud,
  ])
  const hiddenProvider = useAppKey ? 'antigravity' : 'antigravity_app'
  const billingPending = !boundProvider && readyCatalog?.native.billingPending
  const billingFailed = !boundProvider && readyCatalog?.native.billingFailed
  const { models, defaultIdentity } = view(hiddenProvider)
  const identity = draft.model ?? defaultIdentity
  const visibleIdentity = (value: RunnerModelIdentity | null) =>
    value?.runtime === 'acp' &&
    (value.provider === hiddenProvider ||
      ((billingPending || billingFailed) &&
        (value.provider === 'antigravity' || value.provider === 'antigravity_app')))
      ? null
      : value
  const selectedEntry =
    identity && visibleIdentity(identity) ? byIdentity.get(runnerModelKey(identity)) : undefined
  const selectedModel = useMemo(
    () =>
      identity
        ? selectedEntry
          ? resolveRuntimeProvider(
              selectedEntry.model.runtime?.family
            ).standInPolicy.resolveDisplayModel(models, selectedEntry.model, {
              byIdentity,
              bySelection,
              identityKey: runnerModelKey,
            })
          : {
              name: identity.model_id,
              type: 'runtime' as const,
              displayName: identity.model_id,
              modelId: identity.model_id,
              runtime: { family: identity.runtime },
            }
        : null,
    [byIdentity, bySelection, identity, models, selectedEntry]
  )
  const resolve = (model: UnifiedModel | null, options?: ModelOptions) => {
    if (!model) return null
    return visibleIdentity(
      resolveRuntimeProvider(model.runtime?.family).standInPolicy.resolveModelIdentity(
        model,
        options,
        { byIdentity, bySelection, identityKey: runnerModelKey }
      )
    )
  }
  const isSourceLoading = (source: CatalogSource) => {
    if (!active) return true
    const state = readyCatalog?.[source]
    const native = readyCatalog?.native
    const waitingForRunner =
      !cloudOnly && source === 'cloud' && native && !native.valid && !native.error
    return Boolean(
      (cloudOnly || (services?.standInApi && deviceId)) &&
      (!state || state.pending || (!state.valid && !state.error) || waitingForRunner)
    )
  }
  const isLoadingModel = (model: UnifiedModel | null) => {
    if (!active) return true
    if (billingPending) {
      const provider =
        model === selectedModel ? identity?.provider : model?.config?.providerInstanceId
      if (provider === 'antigravity' || provider === 'antigravity_app') return true
    }
    if (cloudOnly) return isSourceLoading('cloud')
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
    native:
      readyCatalog?.native.billingFailed && (boundProvider || selectedEntry)
        ? null
        : (readyCatalog?.native.error ?? null),
    cloud: readyCatalog?.cloud.error ?? null,
  }
  return {
    refresh,
    retryCatalog: () => {
      if (!active) return
      const missing = identity && !selectedEntry
      store.retry(errors, missing ? (identity.source === 'cloud' ? 'cloud' : 'native') : undefined)
    },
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
      resolveRuntimeProvider(model.runtime?.family).standInPolicy.resolveDisplayModel(
        models,
        model,
        { byIdentity, bySelection, identityKey: runnerModelKey }
      ),
    getModelOptionId: (model: UnifiedModel) => {
      const identity = resolve(model)
      return identity ? runnerModelKey(identity) : model.name
    },
  }
}
