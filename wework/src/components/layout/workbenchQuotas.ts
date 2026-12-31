import {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  useCallback,
} from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import { localQuotaAvailability } from '@/api/local/localQuotaAvailability'
import { getWegentUsageDisplay } from '@/api/wegentUsage'
import { useLocalCodexSubscriptionEnabled } from '@/features/app-preferences/useLocalCodexSubscriptionEnabled'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { LocalRuntimeNoticeContext } from '@/features/local-runtime/localRuntimeNoticeContext'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import {
  LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
  matchesProviderDevice,
  type LocalModelSettingsChange,
} from '@/features/model-settings/localModelSettings'
import { getRuntimeProviderExtension, type RuntimeUsageAvailability } from '@/providers'

function useCloudQuota(start: boolean) {
  const { isConnected, apiBaseUrl, token, serviceKey } = useOptionalCloudConnection()
  const connected = Boolean(isConnected && apiBaseUrl && token)
  const cloud = useMemo(
    () =>
      createAsyncResource(serviceKey, signal =>
        getWegentUsageDisplay({ isConnected, apiBaseUrl, token }, signal)
      ),
    [isConnected, apiBaseUrl, token, serviceKey]
  )
  const cloudSnapshot = useSnapshot(cloud, start && connected)
  return { connected, cloudSnapshot, reloadCloud: () => reload(cloud) }
}

function useProviderQuota(
  provider: 'acp' | 'codex',
  revision: number,
  discover: boolean,
  confirmed?: RuntimeUsageAvailability | null
) {
  const service = getRuntimeProviderExtension(provider, 'usage')
  const check = useMemo(
    () =>
      createAsyncResource(
        `${provider}-availability:${revision}`,
        async () => (await service?.getUsageAvailability?.()) ?? { available: false, scope: null }
      ),
    [provider, revision, service]
  )
  const availability = useSnapshot(check, discover && !confirmed && !!service?.getUsageAvailability)
  const account = confirmed ?? availability.data
  const available = availability.status !== 'error' && account?.available === true
  const scope = available ? account?.scope : null
  const usage = useMemo(() => {
    if (!service || !available) return null
    const load = async (signal: AbortSignal, readOnly: boolean) => {
      try {
        return await service.getUsageDisplay({ readOnly })
      } catch (error) {
        if (
          !signal.aborted &&
          check.hasSubscribers() &&
          error instanceof DshExecutorTransportError &&
          [
            'authentication_required',
            'provider_unavailable',
            'quota_unavailable',
            'configuration_changed',
          ].includes(error.code)
        )
          void check.reload()
        throw error
      }
    }
    return createAsyncResource(`${provider}-quota:${scope}`, signal => load(signal, true), {
      loadOnExplicitReload: signal => load(signal, false),
    })
  }, [check, provider, service, scope, available])
  const reading = useSnapshot(usage, discover)
  const snapshot =
    availability.status === 'loading' || availability.status === 'error'
      ? { ...reading, status: availability.status }
      : reading
  return { availability, scope, snapshot, service, reload: () => reload(usage) }
}

function useLocalQuotaRevisions(active: boolean) {
  const [codex, setCodex] = useState<{
    revision: number
    previous?: RuntimeUsageAvailability | null
  }>({ revision: 0 })
  const refreshCodex = () => {
    const previous = localQuotaAvailability.getSnapshot().codex
    setCodex(value => ({ revision: value.revision + 1, previous }))
  }
  const [antigravity, setAntigravity] = useState(0)
  const refreshLocal = () => {
    refreshCodex()
    setAntigravity(value => value + 1)
  }
  useDOMEvent<LocalModelSettingsChange>(
    'window',
    LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
    ({ detail }) => {
      if (detail?.catalogOnly || detail?.configs) return
      if (detail?.providerKind && detail.providerKind !== 'antigravity') return
      if (detail?.providerDeviceId) {
        if (matchesProviderDevice(detail.providerDeviceId, getKnownLocalExecutorDeviceId() ?? '')) {
          setAntigravity(value => value + 1)
        }
        return
      }
      refreshLocal()
    },
    { enabled: active }
  )
  return { codex, antigravity, refreshLocal, refreshCodex }
}

export function useQuotaResources(ready: boolean) {
  const { enabled, loaded } = useLocalCodexSubscriptionEnabled()
  const failure = useContext(LocalRuntimeNoticeContext)
  const catalog = useSyncExternalStore(
    localQuotaAvailability.subscribe,
    localQuotaAvailability.getSnapshot
  )
  // Ready follows the active tab. Keep one subscription for the window across tab changes.
  const [started, setStarted] = useState(ready)
  if (ready && !started) setStarted(true)
  const [inspect, setInspect] = useState(false)
  const activate = useCallback(() => setInspect(true), [])
  const active = started || inspect
  const cloud = useCloudQuota(active)
  const revisions = useLocalQuotaRevisions(active)
  const canReadLocal = !failure && active
  const shouldRead = (
    availability: RuntimeUsageAvailability | null | undefined,
    revision: number
  ) =>
    canReadLocal &&
    (availability?.available === true ||
      (availability === undefined && catalog.discoverMissing === true) ||
      inspect ||
      revision > 0)
  const anti = useProviderQuota(
    'acp',
    revisions.antigravity,
    shouldRead(catalog.antigravity, revisions.antigravity)
  )
  // A manual refresh can recheck auth even if the picker has not refreshed yet.
  const { revision, previous } = revisions.codex
  const catalogAuth = previous === catalog.codex ? undefined : catalog.codex
  const codex = useProviderQuota(
    'codex',
    revision,
    loaded && enabled && shouldRead(catalogAuth, revision),
    catalogAuth
  )
  const codexEnabled = loaded && enabled && !!codex.service
  const { availability, scope } = anti
  // Keep the identity, visibility and refresh policy of each source together.
  // Both the account menu and the status bar render this same window snapshot.
  const sources = [
    {
      id: 'codex',
      name: 'Codex',
      titleKey: 'workbench.remaining_usage',
      ...codex,
      showInMenu: codexEnabled,
      showInBar: codexEnabled,
      reload: revisions.refreshCodex,
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      titleKey: 'workbench.antigravity_remaining_usage',
      ...anti,
      showInMenu: !!availability.data?.available,
      showInBar: !!availability.data?.available || availability.status === 'error',
    },
    {
      id: 'wegent',
      name: 'Wegent',
      titleKey: 'workbench.wegent_remaining_usage',
      snapshot: cloud.cloudSnapshot,
      showInMenu: true,
      showInBar: cloud.connected,
      connected: cloud.connected,
      reload: cloud.reloadCloud,
    },
  ] as const
  return {
    sources,
    availability,
    scope,
    activate,
    refresh() {
      if (availability.data?.available) {
        revisions.refreshCodex()
        anti.reload()
      } else {
        revisions.refreshLocal()
      }
      cloud.reloadCloud()
    },
  }
}

export type QuotaSource = ReturnType<typeof useQuotaResources>['sources'][number]

export const QuotaContext = createContext<ReturnType<typeof useQuotaResources> | null>(null)
export const ActivateQuotaContext = createContext<
  ReturnType<typeof useQuotaResources>['activate'] | null
>(null)

export function useWorkbenchQuotas() {
  const resources = useContext(QuotaContext)
  if (!resources) throw new Error('Missing WorkbenchStatusLayout')
  return resources
}

export function useActivateWorkbenchQuotas() {
  return useContext(ActivateQuotaContext)
}

type Resource<T> = ReturnType<typeof createAsyncResource<T>>

function reload<T>(resource: Resource<T> | undefined | null) {
  if (resource?.hasSubscribers() && resource.getSnapshot().status !== 'loading')
    void resource.reload()
}

function useSnapshot<T>(resource: Resource<T> | undefined | null, enabled: boolean) {
  const active = enabled && resource
  const read = active ? active.getSnapshot : getIdleResourceSnapshot
  return useSyncExternalStore(active ? active.subscribe : subscribeIdleResource, read, read)
}
