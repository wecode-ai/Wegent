import { lazy, Suspense, useState, type ReactNode } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { RefreshCw } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { ActiveDeviceResources } from './deviceAccountSource'
import { PluginDevicePicker } from './PluginDevicePicker'
import {
  CardContext,
  Context,
  useView,
  usePluginDeviceView,
  type Section,
} from './usePluginDeviceView'
const Dialog = lazy(() => import('./DeviceManagementDialog'))
export function PluginDeviceProvider({ children }: { children: ReactNode }) {
  const [section, open] = useState<Section>()
  const { resources, value, card, owner } = useView(open)
  return (
    <Context.Provider value={value}>
      <ActiveDeviceResources.Provider value={resources}>
        <CardContext.Provider value={card}>{children}</CardContext.Provider>
        {section && (
          <Suspense fallback={null}>
            <Dialog key={owner} initialSection={section} onClose={() => open(undefined)} />
          </Suspense>
        )}
      </ActiveDeviceResources.Provider>
    </Context.Provider>
  )
}

export function PluginDeviceHeader() {
  const view = usePluginDeviceView()
  const { t } = useTranslation('common')
  const { isConnected } = useOptionalCloudConnection()
  const { access, remote, device, open } = view
  const reachable = access === 'local' || access === 'remote' || access === 'peer'
  const message = view.retryFailed
    ? t('workbench.cloud_work_computers_load_failed')
    : !reachable && device
      ? t(`workbench.device_management_${access}`)
      : view.error
        ? t('workbench.device_management_load_failed')
        : view.receiptError
          ? t('workbench.device_management_receipts_failed')
          : view.pending
            ? t('workbench.plugin_view_pending', { count: view.pending })
            : null
  const refresh = t('common.refresh')
  return (
    <div
      data-testid="plugin-device-header"
      data-device-id={device?.device_id}
      className="electron-titlebar-interactive-region relative flex min-w-0 flex-wrap items-center gap-1 text-sm"
    >
      <PluginDevicePicker />
      {remote && (
        <IconButton
          density="compact"
          tooltip={refresh}
          aria-label={refresh}
          data-testid="plugin-device-refresh"
          disabled={view.busy}
          pending={view.refreshing}
          onClick={view.refresh}
        >
          <RefreshCw className="size-4" aria-hidden />
        </IconButton>
      )}
      {reachable && (
        <>
          {isConnected && (
            <Button
              variant="ghost"
              size="sm"
              data-testid="plugin-device-sync"
              onClick={() => open('sync')}
            >
              {t('workbench.device_management_account')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            data-testid="plugin-device-auth"
            onClick={() => open('auth')}
          >
            {t('workbench.device_management_auth')}
          </Button>
        </>
      )}
      {message && (
        <span className="basis-full text-xs text-text-secondary" role="status">
          {message}
        </span>
      )}
    </div>
  )
}
