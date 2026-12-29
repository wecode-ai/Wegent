import {
  useCallback,
  useMemo,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react'
import { dequal } from 'dequal'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import { LOCAL_CONNECTOR_AUTH_CHANGED_EVENT } from '@/api/local/localConnectorAuthEvents'
import { isGithubCliTarget } from '@/api/local/githubCli'
import {
  canSyncLocalLogin,
  deviceAuthTarget,
  isPythonRuntimeUnavailableError,
  localConnectorAuthHealth,
  pluginDetailAuthState,
  pluginLocalConnectorAuthTarget,
  type LocalConnectorAuthTarget,
  type PluginDetailAuthState,
} from '@/api/local/localConnectorAuth'
import { getErrorMessage } from '@/lib/error-message'
import type { InstalledPluginItem } from '@/components/plugins/PluginManagementRows'
import {
  isCloudManagedInstalledPlugin,
  isWegentManagedStorePlugin,
} from '@/components/plugins/installedPluginMerge'
import { installedPluginMarketplaceId } from '@/components/plugins/pluginDistribution'
import type { PluginCatalogInput } from './pluginCatalogState'
import type { PluginDetailActionError } from './pluginDetailActionError'

interface HealthInput {
  detail: InstalledPluginItem | null
  usableOnThisDevice: boolean
  t: PluginCatalogInput['t']
  revision: number
  busy: boolean
}
interface HealthReadReceipt {
  isCurrent(): boolean
}

// An ambiguous managed account must never become an untargeted login or logout.
type ManagedBinding = Pick<LocalConnectorAuthTarget, 'accountId' | 'connectionId'> | 'ambiguous'

const toolErrors = {
  local_auth_tool_missing: 'workbench.plugins_managed_tool_missing',
  local_auth_tool_download_failed: 'workbench.plugins_managed_tool_download_failed',
  local_auth_tool_checksum_failed: 'workbench.plugins_managed_tool_invalid',
  local_auth_tool_archive_invalid: 'workbench.plugins_managed_tool_invalid',
  local_auth_tool_binary_missing: 'workbench.plugins_managed_tool_invalid',
  local_auth_tool_install_failed: 'workbench.plugins_managed_tool_install_failed',
} as const

export function managedToolError(
  error: unknown,
  target: LocalConnectorAuthTarget,
  t: HealthInput['t']
) {
  const tool = target.localAuth?.tool
  if (tool?.source !== 'managed' || !(error instanceof Error) || !('code' in error)) return null
  if (typeof error.code !== 'string' || !Object.hasOwn(toolErrors, error.code)) return null
  return t(toolErrors[error.code as keyof typeof toolErrors], { tool: tool.id })
}

// Only a retry inside the current account/device scope can survive a detail replacement.
function sameConnectorTargets(first: InstalledPluginItem['raw'], next: InstalledPluginItem['raw']) {
  const a = first.spec
  const b = next.spec
  return (
    a.pluginId === b.pluginId &&
    a.releaseId === b.releaseId &&
    a.version === b.version &&
    a.packageRef?.checksum === b.packageRef?.checksum &&
    a.source.pluginKey === b.source.pluginKey &&
    installedPluginMarketplaceId(first) === installedPluginMarketplaceId(next) &&
    isWegentManagedStorePlugin(first) === isWegentManagedStorePlugin(next) &&
    dequal(a.components.connectors, b.components.connectors)
  )
}

export function createPluginConnectorHealthState(key: string) {
  let input: HealthInput | undefined
  let snapshot: {
    states: Record<string, PluginDetailAuthState>
    bindings: Record<string, ManagedBinding | undefined>
    error: string | null
  } = { states: {}, bindings: {}, error: null }
  const failures = new Map<string, string>()
  const targets = new Map<string, LocalConnectorAuthTarget>()
  let generation = 0
  let request = 0
  let operation = 0
  let latestRead:
    | {
        request: number
        generation: number
        operation: number
        preparing: boolean
        promise: Promise<HealthReadReceipt | null>
      }
    | undefined
  const invalidateOperation = () => {
    operation += 1
    request += 1
    latestRead = undefined
  }
  // A superseding health read may carry the same explicit intent, never a newer action.
  const followRead = (read: number, version: number, action: number) => {
    const next = latestRead
    return next && next.request > read && next.generation === version && next.operation === action
      ? next.promise
      : null
  }
  let initialized = false
  const observers = new Set<() => void>()
  const publish = (patch: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...patch }
    observers.forEach(listener => listener())
  }
  const readConnector = async (
    slug: string,
    target: LocalConnectorAuthTarget,
    t: HealthInput['t'],
    mode: 'passive' | 'refresh' | 'retry' | 'login'
  ) => {
    let binding = target.purpose === 'managed_recovery' ? snapshot.bindings[slug] : undefined
    try {
      const device = deviceAuthTarget(target)
      const managed = target.localAuth?.tool?.source === 'managed'
      const prepare = managed && (mode === 'retry' || (mode === 'login' && failures.has(slug)))
      const action = operation
      const check = (prepareRuntime: boolean) =>
        localConnectorAuthHealth(device, { bypassCache: mode !== 'passive', prepareRuntime })
      // Join an initial passive probe. Only a missing runtime needs another request.
      const health = await check(prepare).catch(error => {
        if (
          mode === 'login' &&
          managed &&
          !prepare &&
          action === operation &&
          observers.size &&
          (error?.code === 'local_auth_tool_missing' || isPythonRuntimeUnavailableError(error))
        ) {
          return check(true)
        }
        throw error
      })
      if (target.purpose === 'managed_recovery') {
        if (health.reasonCode === 'plugin_auth_account_selection_required') binding = 'ambiguous'
        else if (health.accountId || health.connectionId)
          binding = { accountId: health.accountId, connectionId: health.connectionId }
        else if (health.probeOutcome !== 'retryable_failure') binding = undefined
        if (
          !binding &&
          canSyncLocalLogin(target) &&
          health.localSyncPending &&
          health.localAvailable == null
        )
          return [slug, null, null, binding] as const
      }
      const state = pluginDetailAuthState(health, target, snapshot.states[slug])
      if (
        target.purpose === 'managed_recovery' &&
        health.managedState === 'unavailable' &&
        health.probeOutcome === 'retryable_failure'
      )
        return [slug, state, null, binding] as const
      if (state === null)
        throw new Error(
          isGithubCliTarget(target)
            ? t(`workbench.${health.errorCode || 'gh_health_failed'}`, {
                defaultValue: t('workbench.gh_health_failed'),
              })
            : t('workbench.plugins_local_auth_health_failed')
        )
      return [slug, state, null, binding] as const
    } catch (error) {
      return [
        slug,
        null,
        managedToolError(error, target, t) ??
          getErrorMessage(error, t('workbench.plugins_local_auth_health_failed')),
        binding,
      ] as const
    }
  }
  const refresh = (bypassCache = false, retrySlug?: string): Promise<HealthReadReceipt | null> => {
    const latest = input
    if (!latest || !observers.size) return Promise.resolve(null)
    // A window focus notification during a download must not supersede its result.
    if (latestRead?.preparing) return latestRead.promise
    const prepareSlug = bypassCache
      ? (retrySlug ?? (snapshot.error ? failures.keys().next().value : undefined))
      : undefined
    const read = ++request
    if (!latest.usableOnThisDevice) {
      if (Object.keys(snapshot.bindings).length || snapshot.error)
        publish({ states: {}, bindings: {}, error: null })
      return Promise.resolve(null)
    }
    if (latest.busy) return Promise.resolve(null)
    const selected = prepareSlug ? targets.get(prepareSlug) : undefined
    if (prepareSlug && !selected) return Promise.resolve(null)
    // The manifest slug identifies the row even when the host routes it to a different CLI.
    const connectors =
      prepareSlug && selected ? [[prepareSlug, selected] as const] : Array.from(targets)
    if (!connectors.length) {
      if (Object.keys(snapshot.bindings).length || snapshot.error)
        publish({ states: {}, bindings: {}, error: null })
      return Promise.resolve(null)
    }
    const version = generation
    const action = operation
    const mode = selected ? 'retry' : bypassCache ? 'refresh' : 'passive'
    const pending: Promise<HealthReadReceipt | null> = Promise.all(
      connectors.map(([slug, target]) => readConnector(slug, target, latest.t, mode))
    ).then(entries => {
      if (!observers.size || generation !== version || operation !== action) return null
      if (read !== request) return followRead(read, version, action)
      const states: typeof snapshot.states = prepareSlug ? { ...snapshot.states } : {}
      const bindings: typeof snapshot.bindings = prepareSlug ? { ...snapshot.bindings } : {}
      if (!prepareSlug) failures.clear()
      for (const [slug, state, error, binding] of entries) {
        if (error) failures.set(slug, error)
        else failures.delete(slug)
        bindings[slug] = binding
        const known = state ?? snapshot.states[slug]
        if (binding === 'ambiguous') delete states[slug]
        else if (known) states[slug] = known
      }
      publish({ states, bindings, error: failures.values().next().value ?? null })
      if (read !== request) return followRead(read, version, action)
      return {
        isCurrent: () =>
          observers.size > 0 &&
          generation === version &&
          operation === action &&
          input?.usableOnThisDevice === true &&
          !input.busy,
      }
    })
    latestRead = {
      request: read,
      generation: version,
      operation: action,
      promise: pending.finally(() => {
        if (latestRead?.request === read) latestRead.preparing = false
      }),
      preparing: !!prepareSlug,
    }
    return latestRead.promise
  }
  return {
    key,
    getSnapshot: () => snapshot,
    isCurrent: () => observers.size > 0,
    subscribe(next: HealthInput, listener: () => void) {
      const plugin = next.detail?.raw
      const previous = input?.detail?.raw
      const targetsChanged =
        input?.revision !== next.revision ||
        (previous !== plugin &&
          !(latestRead?.preparing && previous && plugin && sameConnectorTargets(previous, plugin)))
      if (targetsChanged) {
        targets.clear()
        failures.clear()
        if (plugin) {
          const marketplaceId = installedPluginMarketplaceId(plugin) ?? ''
          const managed =
            isCloudManagedInstalledPlugin(plugin) || isWegentManagedStorePlugin(plugin)
          for (const connector of plugin.spec.components.connectors ?? []) {
            const target = pluginLocalConnectorAuthTarget(
              plugin.spec.source.pluginKey,
              marketplaceId,
              connector,
              managed
            )
            if (target) targets.set(connector.slug, target)
          }
        }
      }
      const operationChanged =
        (targetsChanged && latestRead?.preparing) ||
        input?.revision !== next.revision ||
        input?.usableOnThisDevice !== next.usableOnThisDevice ||
        input?.busy !== next.busy
      if (input && operationChanged) invalidateOperation()
      const refreshNeeded =
        targetsChanged || operationChanged || input?.t !== next.t || !initialized
      input = next
      observers.add(listener)
      if (refreshNeeded) {
        initialized = true
        refresh()
      }
      return () => {
        observers.delete(listener)
        queueMicrotask(() => {
          if (!observers.size) {
            generation += 1
            invalidateOperation()
            initialized = false
          }
        })
      }
    },
    refresh,
    readConnector,
    invalidateOperation,
    clearError() {
      invalidateOperation()
      failures.clear()
      if (snapshot.error !== null) publish({ error: null })
    },
    clear() {
      invalidateOperation()
      failures.clear()
      publish({ states: {}, bindings: {}, error: null })
    },
    remember(slug: string, state: PluginDetailAuthState, binding?: ManagedBinding) {
      if (!observers.size || !input?.usableOnThisDevice) return
      invalidateOperation()
      publish({
        states: { ...snapshot.states, [slug]: state },
        bindings: { ...snapshot.bindings, [slug]: binding },
        error: null,
      })
    },
  }
}

/** Foreground failures remain visible independently of optional background health. */
export function pluginConnectorActionError(
  action: PluginDetailActionError | null,
  detailId: string | number | null,
  healthError: string | null
) {
  if (action && String(action.pluginId) === String(detailId)) return action
  return healthError && detailId !== null
    ? { pluginId: detailId, message: healthError, source: 'auth-health' as const }
    : null
}

/** Only a newly admitted explicit health read can retire the error it observed. */
export function usePluginConnectorHealth(
  input: HealthInput & {
    scope: readonly unknown[]
    actionError: PluginDetailActionError | null
    setActionError: Dispatch<SetStateAction<PluginDetailActionError | null>>
    captureScope(): () => boolean
  }
) {
  const key = JSON.stringify(input.scope)
  const source = useMemo(() => createPluginConnectorHealthState(key), [key])
  const observation = useMemo(
    () => ({
      detail: input.detail,
      usableOnThisDevice: input.usableOnThisDevice,
      t: input.t,
      revision: input.revision,
      busy: input.busy,
    }),
    [input.detail, input.usableOnThisDevice, input.t, input.revision, input.busy]
  )
  const subscribe = useCallback(
    (notify: () => void) => source.subscribe(observation, notify),
    [source, observation]
  )
  const snapshot = useSyncExternalStore(subscribe, source.getSnapshot, source.getSnapshot)
  const refresh = (bypassCache = false) => {
    const observedError = input.actionError
    const isCurrent = input.captureScope()
    void source.refresh(bypassCache, observedError?.connectorSlug).then(receipt => {
      if (
        !receipt?.isCurrent() ||
        !isCurrent() ||
        observedError?.source === 'detail-read' ||
        observedError?.source === 'configuration'
      )
        return
      input.setActionError(current => (current === observedError ? null : current))
    })
  }
  useWindowEvent('focus', () => refresh())
  useDOMEvent('window', LOCAL_CONNECTOR_AUTH_CHANGED_EVENT, () => {
    // Account changes get a new source. A poll in the same scope only invalidates pending reads.
    source.invalidateOperation()
    refresh()
  })
  return { source, snapshot, retry: () => refresh(true) }
}
