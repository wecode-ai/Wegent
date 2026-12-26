import { useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ChevronDown } from 'lucide-react'
import { createHttpClient } from '@/api/http'
import { createPluginApi } from '@/api/plugins'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { localPluginId } from '@/components/plugins/installedPluginMerge'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import {
  createLocalDevicePluginApi,
  resolveLocalPluginDeviceRouteId,
} from '@/features/plugins/pluginDeviceApi'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/api'
import { Inventory, PluginIdentity } from './Inventory'
import { receiptState } from './deviceManagement'

interface Props {
  device: DeviceInfo
  access: 'local' | 'peer' | 'remote'
  busy: boolean
  beginWrite(operation: 'reconcile'): (() => void) | null
}

export function AccountPlugins(props: Props) {
  const { t } = useTranslation('common')
  const { apiBaseUrl, token, isConnected } = useOptionalCloudConnection()
  const [expanded, setExpanded] = useState(false)
  if (!apiBaseUrl || !token || !isConnected) return null
  return (
    <div className="border-t border-border pt-3">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={expanded}
        disabled={props.busy}
        data-testid="device-account-plugins"
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronDown aria-hidden className={expanded ? 'size-4' : 'size-4 -rotate-90'} />
        {t('workbench.device_management_account')}
      </Button>
      {expanded && <SyncInventory {...props} apiBaseUrl={apiBaseUrl} token={token} />}
    </div>
  )
}

function SyncInventory({
  device,
  access,
  busy,
  beginWrite,
  apiBaseUrl,
  token,
}: Props & { apiBaseUrl: string; token: string }) {
  const { t } = useTranslation('common')
  const deviceId = device.device_id
  const local = access === 'local'
  const [confirm, setConfirm] = useState(false)
  const [result, setResult] = useState<'pending' | 'requested' | 'failed' | 'busy'>()
  const { receipts, sync } = useMemo(() => {
    const api = createPluginApi(
      createHttpClient({
        baseUrl: apiBaseUrl,
        getToken: () => token,
        redirectOnUnauthorized: false,
      }),
      apiBaseUrl
    )
    const profile = { apiBaseUrl, token }
    const resolve = (id: string) => resolveLocalPluginDeviceRouteId(id, profile)
    const target = local ? createLocalDevicePluginApi(api, resolve, profile) : api
    return {
      receipts: createAsyncResource(deviceId, async signal => {
        const route = local ? await resolve(deviceId) : deviceId
        signal.throwIfAborted()
        const { items } = await api.listInstalledPlugins(route)
        return { items: items.map(plugin => ({ plugin, state: receiptState(plugin, route) })) }
      }),
      sync: () => target.syncInstalledPluginsToDevice(deviceId),
    }
  }, [apiBaseUrl, token, deviceId, local])
  const { status } = useSyncExternalStore(receipts.subscribe, receipts.getSnapshot)
  const synchronize = async () => {
    if (busy || receipts.getSnapshot().status !== 'ready') return
    const release = beginWrite('reconcile')
    setConfirm(false)
    if (!release) return setResult('busy')
    setResult('pending')
    try {
      const response = await sync()
      const ack = response.sync
      const accepted =
        response.deviceId === deviceId &&
        ack.device_id === deviceId &&
        ack.success &&
        !ack.failed &&
        !ack.errors.length &&
        ack.results.every(
          result => result.device_id === deviceId && result.success && !result.errors.length
        ) &&
        !ack.plugins.some(item => item.status === 'failed')
      setResult(accepted ? 'requested' : 'failed')
    } catch {
      setResult('failed')
    } finally {
      release()
      if (receipts.hasSubscribers()) void receipts.reload()
    }
  }
  const action = t('workbench.device_management_sync')
  return (
    <div className="mt-2 space-y-2">
      {result && (
        <p role={result === 'failed' ? 'alert' : 'status'} className="text-sm text-text-secondary">
          {t(`workbench.device_management_sync_${result}`)}
        </p>
      )}
      <Inventory
        resource={receipts}
        title={t('workbench.device_management_receipts')}
        testId="device-plugin-receipts"
        failure={t('workbench.device_management_receipts_failed')}
        empty={t('workbench.device_management_account_empty')}
        busy={busy}
        onRefresh={() => setResult(undefined)}
        actions={
          <Button
            variant="outline"
            size="sm"
            data-testid="device-plugin-sync"
            disabled={busy || status !== 'ready'}
            onClick={() => setConfirm(true)}
          >
            {action}
          </Button>
        }
        render={({ plugin, state }) => (
          <div key={localPluginId(plugin)} className="flex items-center gap-3 py-3 text-sm">
            <PluginIdentity
              plugin={plugin}
              version={plugin.spec.desiredVersion ?? plugin.spec.version}
            />
            <span className="text-xs text-text-secondary">
              {t(`workbench.device_management_receipt_${state}`)}
            </span>
          </div>
        )}
      />
      <ConfirmDialog
        open={confirm}
        title={action}
        description={t('workbench.device_management_sync_confirm', {
          name: device.name,
          id: deviceId,
        })}
        cancelLabel={t('common.cancel')}
        confirmTestId="device-plugin-sync-confirm"
        confirmLabel={action}
        confirmDisabled={busy || status !== 'ready'}
        focusCancel
        onClose={() => setConfirm(false)}
        onConfirm={() => void synchronize()}
      />
    </div>
  )
}
