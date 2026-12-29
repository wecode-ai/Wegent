import { Button } from '@wegent/collaboration/markdown/Button'
import { ChevronDown } from 'lucide-react'
import { useMemo, useState } from 'react'
import { deviceReceiptState } from '@/features/device-management/deviceManagement'
import { usePluginDeviceSelection } from '@/features/device-management/usePluginDeviceSelection'
import { useTranslation } from '@/hooks/useTranslation'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import type { InstalledPlugin } from '@/types/api'

export type PluginDetailDeviceStatus = {
  label: string
  state: string
  deviceId?: string
  actualVersion?: string | null
  receipts: InstalledPlugin
}

export function PluginDeviceSummary({
  remoteStatus,
  accountInstall,
  accountUninstall,
  plugin,
}: {
  remoteStatus?: PluginDetailDeviceStatus
  accountInstall?: boolean
  accountUninstall: boolean
  plugin: InstalledPlugin
}) {
  const { t } = useTranslation('common')
  return (
    <>
      {remoteStatus && (
        <p
          role="status"
          data-testid="plugin-detail-device-status"
          data-state={remoteStatus.state}
          data-device-id={remoteStatus.deviceId}
          data-version={remoteStatus.actualVersion}
          className="mt-3 text-sm text-text-secondary"
        >
          {remoteStatus.state === 'absent'
            ? t('workbench.plugin_detail_device_absent')
            : remoteStatus.label}
        </p>
      )}
      {(accountInstall || accountUninstall) && (
        <p className="mt-2 text-sm text-text-secondary">
          {t(
            accountInstall
              ? 'workbench.plugin_detail_account_install_hint'
              : 'workbench.plugin_detail_account_scope_hint'
          )}
        </p>
      )}

      <PluginDeviceReceipts plugin={remoteStatus?.receipts ?? plugin} />
    </>
  )
}

function PluginDeviceReceipts({ plugin }: { plugin: InstalledPlugin }) {
  const { t } = useTranslation('common')
  const { directory, target, select } = usePluginDeviceSelection()
  const [expanded, setExpanded] = useState(false)
  // The account response already carries receipts. Only the chosen device is queried live.
  const receipts = useMemo(
    () =>
      plugin.status.devices?.flatMap(receipt => {
        const device = directory.byId.get(receipt.deviceId)
        if (!device || device.device_id === target?.device_id) return []
        return [{ device, receipt }]
      }),
    [directory, plugin.status.devices, target?.device_id]
  )
  if (!receipts?.length) return null
  return (
    <section className="mt-3">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={expanded}
        data-testid="plugin-detail-receipts"
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronDown className={expanded ? 'size-4' : 'size-4 -rotate-90'} aria-hidden />
        {t('workbench.plugin_detail_other_receipts')}
      </Button>
      {expanded && (
        <ul className="divide-y divide-border/40">
          {receipts.map(({ device, receipt }) => {
            const name = getWorkbenchDeviceDisplayName(
              device,
              device.device_id,
              t('workbench.cloud_work_this_computer')
            )
            const state = deviceReceiptState(plugin, receipt)
            return (
              <li key={device.device_id} className="flex items-center gap-3 py-1 text-sm">
                <span className="min-w-0 flex-1 truncate" title={device.device_id}>
                  {name}
                </span>
                <span className="text-text-secondary">
                  {t(`workbench.device_management_receipt_${state}`)}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`plugin-detail-view-device-${device.device_id}`}
                  aria-label={t('workbench.plugin_detail_view_device', { name })}
                  onClick={() => select(device)}
                >
                  {t('workbench.plugin_detail_view_receipt')}
                </Button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
