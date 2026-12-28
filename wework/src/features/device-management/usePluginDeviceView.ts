import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { createContext, useContext, useState, useMemo, useSyncExternalStore } from 'react'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { pluginMarketplaceCacheKey } from '@/features/plugins/pluginMarketplaceCache'
import {
  pluginDeviceSyncDiagnostic,
  subscribePluginDeviceSync,
} from '@/features/plugins/pluginDeviceAutoSync'
import { queuePluginTrial } from '@/features/plugins/pluginTrial'
import { navigateTo } from '@/lib/navigation'
import { projectEditingDeviceRevision } from '@/lib/project-editing-capabilities'
import { useTranslation } from '@/hooks/useTranslation'
import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'
import { usePluginDeviceSelection } from './usePluginDeviceSelection'
import { createDeviceAccount } from './deviceAccountSource'
import { createDeviceInventory } from './deviceInventorySource'
import {
  devicePluginIndex,
  resolveDeviceState,
  pluginIndex,
  needsDeviceSync,
} from './pluginDeviceStatus'

export type Section = 'plugins' | 'auth' | 'skills' | 'sync'
const empty: InstalledPlugin[] = []
const idle = () => false

function useResources() {
  const { services, state } = useWorkbench()
  const connection = useOptionalCloudConnection()
  const { apiBaseUrl, token, isConnected } = connection
  const owner = resolveWorkbenchOwnership(connection, state.user).key
  const { device, target, access, directory } = usePluginDeviceSelection()
  const { t } = useTranslation('common')
  const remote = !!target && target.device_type !== 'local'
  const deviceId = device?.device_id
  const revision = projectEditingDeviceRevision(device ?? null)
  const resources = useMemo(() => {
    if (!deviceId || !services || !(access === 'remote' || access === 'peer')) return
    const inventory = createDeviceInventory(
      services,
      deviceId,
      access,
      pluginMarketplaceCacheKey(apiBaseUrl, token),
      key => t(key)
    )
    const account =
      isConnected && apiBaseUrl && token
        ? createDeviceAccount(apiBaseUrl, token, deviceId, false)
        : undefined
    const refresh = () => {
      inventory.refresh()
      void inventory.plugins.reload()
      void account?.receipts.reload()
    }
    // Account installs complete on the native controller. Recheck only the displayed device.
    const observe = (listener: () => void) => {
      const stop = inventory.observe(listener)
      const local = directory.localDeviceId
      let lease = pluginDeviceSyncDiagnostic(local)
      const unbind = subscribePluginDeviceSync(() => {
        const next = pluginDeviceSyncDiagnostic(local)
        if (
          lease.owner &&
          !next.owner &&
          ['install', 'policy', 'auto-update'].includes(lease.owner) &&
          !inventory.busy()
        )
          refresh()
        lease = next
      })
      return () => {
        stop()
        unbind()
      }
    }
    return {
      scope: JSON.stringify([owner, device?.id, revision]),
      deviceId,
      inventory,
      account,
      refresh,
      observe,
    }
  }, [
    services,
    owner,
    deviceId,
    device?.id,
    revision,
    access,
    apiBaseUrl,
    token,
    isConnected,
    directory.localDeviceId,
    t,
  ])
  return { device: access === 'unavailable' ? target : device, remote, access, resources, owner }
}

export function useView(open: (section: Section) => void) {
  const { device, remote, access, resources, owner } = useResources()
  const { t } = useTranslation('common')
  const { refreshDevices } = useWorkbench()
  const inventory = resources?.inventory
  const receipts = resources?.account?.receipts
  const busy = useSyncExternalStore(
    resources?.observe ?? subscribeIdleResource,
    inventory?.busy ?? idle
  )
  const listing = useSyncExternalStore(
    inventory?.plugins.subscribe ?? subscribeIdleResource,
    inventory?.plugins.getSnapshot ?? getIdleResourceSnapshot
  )
  const reports = useSyncExternalStore(
    receipts?.subscribe ?? subscribeIdleResource,
    receipts?.getSnapshot ?? getIdleResourceSnapshot
  )
  const installed = listing.data?.items ?? empty
  const account = useMemo(() => reports.data?.items.map(row => row.plugin) ?? empty, [reports.data])
  const actual = useMemo(() => pluginIndex(installed, p => p), [installed])
  const expected = useMemo(
    () => pluginIndex(reports.data?.items ?? [], r => r.plugin),
    [reports.data]
  )
  const lookup = useMemo(() => devicePluginIndex(actual, expected), [actual, expected])
  const error = listing.status === 'error' || Boolean(listing.data?.partial)
  const loading = !!inventory && !listing.data && !error
  const unavailable = !resources
    ? access === 'offline'
      ? 'offline'
      : 'unknown'
    : loading
      ? 'loading'
      : error
        ? 'unknown'
        : undefined
  const status = useMemo(
    () => (item: InstalledPlugin | PluginMarketplaceItem) => {
      const match = lookup(item)
      const state = resolveDeviceState(match, unavailable)
      const needsSync = match.accountInstalled && needsDeviceSync(state)
      const label =
        state === 'loading'
          ? t('common.loading')
          : state === 'disabled'
            ? t('workbench.device_management_disabled')
            : state === 'offline'
              ? t('workbench.connection_status_offline')
              : state === 'local'
                ? t('workbench.plugin_view_local')
                : state === 'absent'
                  ? t('workbench.plugins_install')
                  : state === 'unknown'
                    ? t('workbench.plugin_view_unknown')
                    : t(`workbench.device_management_receipt_${state}`)
      return { ...match, state, label, needsSync }
    },
    [lookup, unavailable, t]
  )
  const pending = useMemo(
    () =>
      unavailable
        ? 0
        : account.reduce(
            (count, p) => count + Number(needsDeviceSync(resolveDeviceState(lookup(p)))),
            0
          ),
    [account, lookup, unavailable]
  )
  const [retryFailed, setRetryFailed] = useState<string>()
  const value = useMemo(
    () => ({
      device,
      remote,
      access,
      installed,
      account,
      loading,
      error,
      busy,
      status,
      open,
      pending,
      receiptError: reports.status === 'error',
      retryFailed: retryFailed === device?.device_id && !!retryFailed,
      refreshing: listing.status === 'loading' || reports.status === 'loading',
      refresh: () => {
        if (resources) {
          resources.refresh()
          return
        }
        setRetryFailed(undefined)
        void refreshDevices().catch(() => setRetryFailed(device?.device_id))
      },
      trial: (plugin: InstalledPlugin, prompt?: string) => {
        if (!resources || error || !plugin.spec.enabled || lookup(plugin).plugin !== plugin) return
        if (
          queuePluginTrial(plugin, {
            prompt,
            openInNewChat: true,
            targetDeviceId: resources.deviceId,
          })
        )
          navigateTo('/')
      },
    }),
    [
      device,
      remote,
      access,
      installed,
      account,
      loading,
      error,
      busy,
      status,
      open,
      pending,
      reports.status,
      listing.status,
      resources,
      refreshDevices,
      lookup,
      retryFailed,
    ]
  )
  const card = useMemo(() => (remote ? { status, open } : null), [remote, status, open])
  return { resources, value, card, owner }
}

export const CardContext = createContext<ReturnType<typeof useView>['card']>(null)
export const Context = createContext<ReturnType<typeof useView>['value'] | null>(null)
export function usePluginDeviceView() {
  const view = useContext(Context)
  if (!view) throw new Error('Missing PluginDeviceProvider')
  return view
}
