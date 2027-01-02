import { lazy, Suspense, useState, type ReactNode } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { CircleAlert, RefreshCw, Settings2 } from 'lucide-react'
import { navigateTo } from '@/lib/navigation'
import { useTranslation } from '@/hooks/useTranslation'
import { isDeviceReachable, useDeviceSections, type Section } from './useDeviceSections'
import { ActiveDeviceResources } from './deviceAccountSource'
import { PluginDevicePicker } from './PluginDevicePicker'
import { CardContext, Context, useView, usePluginDeviceView } from './usePluginDeviceView'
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

interface DeviceMenuProps {
  actions: ReturnType<typeof useDeviceSections>['shortcuts']
  installedCount?: number
  onInspect(section: Section): void
  onRefresh?: () => void
  close(): void
}

function DeviceMenu({ actions, installedCount, onInspect, onRefresh, close }: DeviceMenuProps) {
  return (
    <>
      {actions.length > 0 && (
        <div className="mb-1 border-b border-border pb-1">
          {actions.map(({ section, label, testId, icon: Icon }) => (
            <Button
              key={section}
              variant="ghost"
              className="w-full justify-start font-normal [&_svg]:text-text-secondary"
              aria-haspopup="dialog"
              data-testid={testId}
              onClick={() => {
                close()
                onInspect(section)
              }}
            >
              <Icon aria-hidden />
              {label}
              {section === 'plugins' && installedCount != null && (
                <span className="ml-auto tabular-nums text-text-secondary">{installedCount}</span>
              )}
            </Button>
          ))}
        </div>
      )}
      <DevicePickerFooter close={close} onRefresh={onRefresh} />
    </>
  )
}

export function DevicePickerFooter({
  close,
  onRefresh,
}: Pick<DeviceMenuProps, 'close' | 'onRefresh'>) {
  const { t } = useTranslation('common')
  const refresh = t('workbench.plugin_view_refresh_device')
  return (
    <div className="flex items-center gap-1 text-text-secondary">
      <Button
        variant="ghost"
        className="min-w-0 flex-1 justify-start font-normal"
        data-testid="plugin-device-select-manage"
        onClick={() => {
          close()
          navigateTo('/cloud-work')
        }}
      >
        <Settings2 aria-hidden />
        {t('workbench.manage_devices')}
      </Button>
      {onRefresh && (
        <IconButton
          aria-label={refresh}
          tooltip={refresh}
          data-testid="plugin-device-refresh"
          onClick={() => {
            close()
            onRefresh()
          }}
        >
          <RefreshCw aria-hidden />
        </IconButton>
      )}
    </div>
  )
}

export function PluginDeviceHeader() {
  const [menuOpen, setMenuOpen] = useState(false)
  const view = usePluginDeviceView()
  const { t } = useTranslation('common')
  const { shortcuts, canSync } = useDeviceSections()
  const { access, remote, device, open, refreshing, busy } = view
  const reachable = isDeviceReachable(access)
  const message = view.retryFailed
    ? t('workbench.cloud_work_computers_load_failed')
    : !reachable && device
      ? t(`workbench.device_management_${access}`)
      : view.error
        ? t('workbench.device_management_load_failed')
        : view.receiptError
          ? t('workbench.device_management_receipts_failed')
          : null
  const actions = reachable ? shortcuts : []
  const installedCount = remote && !view.loading && !view.error ? view.installed.length : undefined
  const showPending = reachable && canSync && !message && view.pending > 0
  return (
    <div
      role="group"
      aria-label={t('workbench.device_management_title')}
      data-testid="plugin-device-header"
      data-device-id={device?.device_id}
      className="electron-titlebar-interactive-region relative flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm"
    >
      <PluginDevicePicker
        refreshing={refreshing}
        menu={{
          open: menuOpen,
          tooltip: [
            t('workbench.device_management_target'),
            ...actions.map(action => action.label),
          ].join(' · '),
          onOpenChange: setMenuOpen,
          footer: (
            <DeviceMenu
              actions={actions}
              installedCount={installedCount}
              onInspect={open}
              onRefresh={remote && !busy && !refreshing && !message ? view.refresh : undefined}
              close={() => setMenuOpen(false)}
            />
          ),
        }}
      />
      {showPending && (
        <Button
          variant="ghost"
          size="sm"
          className="text-xs font-normal text-text-secondary"
          aria-haspopup="dialog"
          data-testid="plugin-device-pending"
          onClick={() => open('sync')}
        >
          <span role="status">{t('workbench.plugin_view_pending', { count: view.pending })}</span>
        </Button>
      )}
      {message && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-secondary">
          <span role="status" className="flex min-w-0 items-start gap-1.5">
            <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            {message}
          </span>
          {remote && (
            <Button
              variant="outline"
              size="sm"
              data-testid="plugin-device-refresh"
              disabled={busy || refreshing}
              aria-busy={refreshing}
              onClick={view.refresh}
            >
              <RefreshCw className={refreshing ? 'motion-safe:animate-spin' : ''} aria-hidden />
              {t('workbench.retry')}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
