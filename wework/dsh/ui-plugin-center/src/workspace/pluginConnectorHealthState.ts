import {
  useCallback,
  useMemo,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import { LOCAL_CONNECTOR_AUTH_CHANGED_EVENT } from '@/api/local/localConnectorAuthEvents'
import { isGithubCliTarget } from '@/api/local/githubCli'
import {
  canSyncLocalLogin,
  localConnectorAuthHealth,
  localConnectorAuthDisplayState,
  pluginLocalConnectorAuthTarget,
  type LocalConnectorAuthTarget,
  type PluginConnectorAuthState,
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

export function createPluginConnectorHealthState(key: string) {
  let input: HealthInput | undefined
  let snapshot: {
    states: Record<string, PluginConnectorAuthState>
    bindings: Record<string, ManagedBinding | undefined>
    error: string | null
  } = { states: {}, bindings: {}, error: null }
  let generation = 0
  let request = 0
  let operation = 0
  let latestRead:
    | {
        request: number
        generation: number
        operation: number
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
  const refresh = (bypassCache = false): Promise<HealthReadReceipt | null> => {
    const latest = input
    if (!latest || !observers.size) return Promise.resolve(null)
    const read = ++request
    if (!latest.usableOnThisDevice) {
      if (Object.keys(snapshot.bindings).length || snapshot.error)
        publish({ states: {}, bindings: {}, error: null })
      return Promise.resolve(null)
    }
    if (latest.busy) return Promise.resolve(null)
    const plugin = latest.detail?.raw
    const marketplaceId = plugin ? (installedPluginMarketplaceId(plugin) ?? '') : ''
    const connectors = (plugin?.spec.components.connectors ?? []).flatMap(connector => {
      if (!plugin) return []
      const target = pluginLocalConnectorAuthTarget(
        plugin.spec.source.pluginKey,
        marketplaceId,
        connector,
        isCloudManagedInstalledPlugin(plugin) || isWegentManagedStorePlugin(plugin)
      )
      return target ? [{ connector, target }] : []
    })
    if (!connectors.length) {
      if (Object.keys(snapshot.bindings).length || snapshot.error)
        publish({ states: {}, bindings: {}, error: null })
      return Promise.resolve(null)
    }
    const version = generation
    const action = operation
    const pending: Promise<HealthReadReceipt | null> = Promise.all(
      connectors.map(async ({ connector, target }) => {
        const slug = connector.slug
        let binding = target.purpose === 'managed_recovery' ? snapshot.bindings[slug] : undefined
        try {
          const health = await localConnectorAuthHealth(target, { bypassCache })
          if (target.purpose === 'managed_recovery') {
            const unavailable =
              health.managedState === 'unavailable' && health.probeOutcome === 'retryable_failure'
            if (health.reasonCode === 'plugin_auth_account_selection_required')
              binding = 'ambiguous'
            else if (health.accountId || health.connectionId)
              binding = { accountId: health.accountId, connectionId: health.connectionId }
            else if (health.probeOutcome !== 'retryable_failure') binding = undefined
            if (
              !binding &&
              target.localAuth?.managedRecovery &&
              !health.localSyncPending &&
              health.localAvailable === true &&
              health.reasonCode === 'plugin_auth_disconnected'
            )
              return [slug, 'local_only', null, binding] as const
            // A healthy CLI alone does not override an explicit disconnect or opt into sync.
            const previous = snapshot.states[slug]
            const localFirst =
              health.localSyncPending ||
              (unavailable && previous !== 'disabled' && previous !== 'local_only')
            if (
              localFirst &&
              !binding &&
              canSyncLocalLogin(target) &&
              health.localAvailable !== false
            )
              return [
                slug,
                health.localAvailable === true ? 'connected' : null,
                null,
                binding,
              ] as const
            if (unavailable)
              return [
                slug,
                health.localAvailable === false ? 'disconnected' : null,
                null,
                binding,
              ] as const
          }
          const state = localConnectorAuthDisplayState(health)
          if (state === null)
            throw new Error(
              isGithubCliTarget(target)
                ? latest.t(`workbench.${health.errorCode || 'gh_health_failed'}`, {
                    defaultValue: latest.t('workbench.gh_health_failed'),
                  })
                : latest.t('workbench.plugins_local_auth_health_failed')
            )
          return [slug, state, null, binding] as const
        } catch (error) {
          return [
            slug,
            null,
            getErrorMessage(error, latest.t('workbench.plugins_local_auth_health_failed')),
            binding,
          ] as const
        }
      })
    ).then(entries => {
      if (!observers.size || generation !== version || operation !== action) return null
      if (read !== request) return followRead(read, version, action)
      publish({
        states: Object.fromEntries(
          entries.flatMap(([slug, state, , binding]) => {
            if (binding === 'ambiguous') return []
            const known = state ?? snapshot.states[slug]
            return known ? [[slug, known]] : []
          })
        ),
        bindings: Object.fromEntries(entries.map(([slug, , , binding]) => [slug, binding])),
        error: entries.find(([, , error]) => error)?.[2] ?? null,
      })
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
    latestRead = { request: read, generation: version, operation: action, promise: pending }
    return pending
  }
  return {
    key,
    getSnapshot: () => snapshot,
    isCurrent: () => observers.size > 0,
    subscribe(next: HealthInput, listener: () => void) {
      const changed =
        !input ||
        input.detail !== next.detail ||
        input.usableOnThisDevice !== next.usableOnThisDevice ||
        input.t !== next.t ||
        input.revision !== next.revision ||
        input.busy !== next.busy
      if (
        input &&
        (input.usableOnThisDevice !== next.usableOnThisDevice ||
          input.revision !== next.revision ||
          input.busy !== next.busy)
      )
        invalidateOperation()
      input = next
      observers.add(listener)
      if (changed || !initialized) {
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
    clearError() {
      invalidateOperation()
      if (snapshot.error !== null) publish({ error: null })
    },
    clear() {
      invalidateOperation()
      publish({ states: {}, bindings: {}, error: null })
    },
    remember(slug: string, connected: PluginConnectorAuthState) {
      if (!observers.size || !input?.usableOnThisDevice) return
      invalidateOperation()
      publish({
        states: { ...snapshot.states, [slug]: connected },
        bindings: {
          ...snapshot.bindings,
          [slug]: connected === 'disconnected' ? undefined : snapshot.bindings[slug],
        },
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
    void source.refresh(bypassCache).then(receipt => {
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
  useDOMEvent('window', LOCAL_CONNECTOR_AUTH_CHANGED_EVENT, () => refresh())
  return { source, snapshot, retry: () => refresh(true) }
}
