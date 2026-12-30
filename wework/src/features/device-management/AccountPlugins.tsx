import { ActiveDeviceResources, createDeviceAccount } from './deviceAccountSource'
import { useContext, useMemo, useState, useSyncExternalStore } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ChevronDown } from 'lucide-react'
import { InlinePanel } from '@wegent/collaboration/controls/InlinePanel'
import { createPortal } from 'react-dom'
import { localPluginId } from '@/components/plugins/installedPluginMerge'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/api'
import { Inventory, PluginIdentity } from './Inventory'

interface Props {
  initiallyExpanded?: boolean
  device: DeviceInfo
  access: 'local' | 'peer' | 'remote'
  busy: boolean
  beginWrite(operation: 'reconcile'): (() => void) | null
}

export function AccountPlugins(props: Props) {
  const { t } = useTranslation('common')
  const { apiBaseUrl, token, isConnected } = useOptionalCloudConnection()
  const [expanded, setExpanded] = useState(props.initiallyExpanded ?? false)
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
  const [confirmationHost, setConfirmationHost] = useState<HTMLElement | null>(null)
  const cancel = () => setConfirmationHost(null)
  const [result, setResult] = useState<'pending' | 'requested' | 'failed' | 'busy'>()
  const active = useContext(ActiveDeviceResources)
  const shared = active?.deviceId === deviceId ? active.account : undefined
  const { receipts, sync } = useMemo(
    () => shared ?? createDeviceAccount(apiBaseUrl, token, deviceId, local),
    [shared, apiBaseUrl, token, deviceId, local]
  )
  const { status } = useSyncExternalStore(receipts.subscribe, receipts.getSnapshot)
  const synchronize = async () => {
    if (busy || receipts.getSnapshot().status !== 'ready') return
    const release = beginWrite('reconcile')
    cancel()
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
      if (!shared && receipts.hasSubscribers()) void receipts.reload()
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
            onClick={event =>
              setConfirmationHost(event.currentTarget.closest<HTMLElement>('[role="dialog"]'))
            }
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
      {confirmationHost &&
        createPortal(
          <InlinePanel
            className="device-sync-confirmation flex min-h-0 flex-col p-5"
            aria-labelledby="device-plugin-sync-confirm-title"
            aria-describedby="device-plugin-sync-confirm-description"
            onEscape={cancel}
            restoreFocus='[data-testid="device-management-close"]'
          >
            <h2
              id="device-plugin-sync-confirm-title"
              className="shrink-0 text-heading-sm font-medium"
            >
              {action}
            </h2>
            <p
              id="device-plugin-sync-confirm-description"
              className="mt-2 min-h-0 overflow-y-auto break-words text-sm leading-5 text-text-secondary"
            >
              {t('workbench.device_management_sync_confirm', { name: device.name, id: deviceId })}
            </p>
            <div className="mt-6 flex shrink-0 flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="device-plugin-sync-confirm-cancel-button"
                onClick={cancel}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="device-plugin-sync-confirm"
                disabled={busy || status !== 'ready'}
                onClick={() => void synchronize()}
              >
                {action}
              </Button>
            </div>
          </InlinePanel>,
          confirmationHost
        )}
    </div>
  )
}
