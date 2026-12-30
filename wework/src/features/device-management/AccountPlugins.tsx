import type { createDeviceAccount } from './deviceAccountSource'
import { useImperativeHandle, useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button } from '@wegent/collaboration/markdown/Button'
import { localPluginId } from '@/components/plugins/installedPluginMerge'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/api'
import { Inventory, PluginIdentity } from './Inventory'

export interface SyncReview {
  cancel?: () => void
}

interface Props {
  reviewRef: Ref<SyncReview>
  device: DeviceInfo
  account: ReturnType<typeof createDeviceAccount>
  busy: boolean
  beginWrite(operation: 'reconcile'): (() => void) | null
}

export function AccountPlugins({
  device,
  account: { receipts, sync },
  busy,
  beginWrite,
  reviewRef,
}: Props) {
  const { t } = useTranslation('common')
  const deviceId = device.device_id
  const [step, setStep] = useState<'list' | 'confirm' | 'cancelled'>('list')
  const confirm = step === 'confirm'
  const trigger = useRef<HTMLButtonElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const cancelReview = () => setStep('cancelled')
  useImperativeHandle(reviewRef, () => ({ cancel: confirm ? cancelReview : undefined }))
  useFocusRequest(cancel, undefined, { enabled: confirm })
  useFocusRequest(trigger, undefined, { enabled: step === 'cancelled' })
  const [result, setResult] = useState<'pending' | 'requested' | 'failed' | 'busy'>()
  const { status } = useSyncExternalStore(receipts.subscribe, receipts.getSnapshot)
  const synchronize = async () => {
    if (busy || receipts.getSnapshot().status !== 'ready') return
    const release = beginWrite('reconcile')
    setStep('list')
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
    }
  }
  const action = t('workbench.device_management_sync')
  const disabled = busy || status !== 'ready'
  return (
    <div className="space-y-3">
      {confirm ? (
        <div
          role="group"
          aria-label={action}
          className="space-y-3 rounded-xl border border-border p-4"
        >
          <p id="device-plugin-sync-confirm-description" className="break-words text-sm">
            {t('workbench.device_management_sync_confirm', { name: device.name, id: deviceId })}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              ref={cancel}
              variant="outline"
              size="sm"
              data-testid="device-plugin-sync-confirm-cancel-button"
              aria-describedby="device-plugin-sync-confirm-description"
              onClick={cancelReview}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              data-testid="device-plugin-sync-confirm"
              aria-describedby="device-plugin-sync-confirm-description"
              disabled={disabled}
              onClick={() => void synchronize()}
            >
              {t('workbench.device_management_sync_accept')}
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-text-secondary">{t('workbench.device_management_sync_hint')}</p>
      )}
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
        busy={busy || confirm}
        onRefresh={() => setResult(undefined)}
        actions={
          <Button
            ref={trigger}
            variant="outline"
            size="sm"
            data-testid="device-plugin-sync"
            className={confirm ? 'hidden' : undefined}
            disabled={disabled}
            onClick={() => {
              setResult(undefined)
              setStep('confirm')
            }}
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
    </div>
  )
}
