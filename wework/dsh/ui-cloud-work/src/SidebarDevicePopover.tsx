import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlMenuOption, controlPopup } from '@wegent/collaboration/controls/recipes'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ChevronRight, Cloud, MonitorSmartphone, Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { STATUS_BAR_TEXT_BUTTON_CLASS } from '@/components/layout/paneHeaderStyles'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useTranslation } from '@/hooks/useTranslation'
import { isDeviceRunningTask } from '@/lib/device-capabilities'
import { cn } from '@/lib/utils'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { CloudWorkStatus } from '@/types/workbench'
import {
  cloudDeviceScope,
  matchesCloudDevice,
  requestCloudDevice,
  useActiveCloudDevice,
} from './cloudDeviceNavigation'
import { CloudWorkPagination } from './CloudWorkPagination'
import { pageFor } from './cloudWorkInventory'

type OpenDevice = (device: DeviceInfo) => void

const rowClass = cn(
  controlMenuOption,
  'sidebar-row flex w-full items-center gap-2.5 rounded-[10px] px-2.5 text-base max-md:h-11'
)

function DeviceStatusRow({
  device,
  selected,
  onOpen,
}: {
  device: DeviceInfo
  selected: boolean
  onOpen?: OpenDevice
}) {
  const { t } = useTranslation('common')
  const [expanded, setExpanded] = useState(false)
  const name = getWorkbenchDeviceDisplayName(
    device,
    null,
    t('workbench.runtime_config_current_device_source')
  )
  const kind =
    device.device_type === 'local'
      ? t('workbench.cloud_work_this_computer')
      : device.device_type === 'remote'
        ? t('workbench.cloud_work_remote')
        : device.device_type === 'cloud'
          ? t('workbench.environment_cloud_device')
          : t('workbench.cloud_work_computer_short')
  const offline = device.status === 'offline'
  const running = device.status === 'busy' || isDeviceRunningTask(device)
  const status = offline
    ? t('workbench.connection_status_offline')
    : running
      ? t('workbench.queue_state_running')
      : device.device_type === 'local'
        ? t('workbench.runtime_config_current_device_source')
        : t('workbench.runtime_task_idle')
  return (
    <div>
      <Button
        variant="unstyled"
        type="button"
        className={cn(rowClass, selected && 'bg-sidebar-active')}
        aria-current={selected || undefined}
        data-testid="sidebar-device-details"
        aria-expanded={onOpen ? undefined : expanded}
        onClick={() => (onOpen ? onOpen(device) : setExpanded(!expanded))}
      >
        <span
          aria-hidden="true"
          className={cn(
            'size-[7px] shrink-0 rounded-full',
            offline ? 'bg-text-muted' : running ? 'bg-warning' : 'bg-success'
          )}
        />
        <span className="min-w-0 flex-1 truncate text-left">
          {!name || name === device.device_id || name === status ? kind : name}
        </span>
        <span className="shrink-0 text-xs text-text-secondary">{status}</span>
      </Button>
      {!onOpen && expanded && (
        <div className="break-words pb-2 pl-8 pr-2 text-xs text-text-secondary">
          {kind}
          {device.executor_version && (
            <div>
              {t('workbench.connection_device_version')} {device.executor_version}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function DeviceList({
  devices,
  serviceKey,
  onOpen,
}: {
  devices: DeviceInfo[]
  serviceKey: string
  onOpen?: OpenDevice
}) {
  const current = useActiveCloudDevice(serviceKey)
  const { t } = useTranslation('common')
  const [requested, setPage] = useState(0)
  const { page, pages, rows } = pageFor(requested, devices)
  if (requested !== page) setPage(page)
  return (
    <>
      {rows.map(device => (
        <DeviceStatusRow
          key={device.device_id}
          device={device}
          selected={!!onOpen && matchesCloudDevice(device, current)}
          onOpen={onOpen}
        />
      ))}
      {!rows.length && (
        <p className="px-2 py-1 text-sm text-text-secondary">
          {t('workbench.cloud_work_no_devices')}
        </p>
      )}
      <CloudWorkPagination
        page={page}
        pages={pages}
        openPage={setPage}
        testId="sidebar-device-list"
      />
    </>
  )
}

export function SidebarDevicePopover({
  devices,
  count,
  statusBarCount,
  cloudWorkStatus,
  onAddDevice,
  onOpenCloudWork,
  renderEntry,
}: {
  devices: DeviceInfo[]
  count: number
  statusBarCount?: number
  cloudWorkStatus?: CloudWorkStatus
  onAddDevice: () => void
  onOpenCloudWork: () => void
  renderEntry: (close: () => void, rowClassName: string) => ReactNode
}) {
  const { t } = useTranslation('common')
  const cloud = useOptionalCloudConnection()
  const [open, setOpen] = useState(false)
  const label = t('workbench.sidebar_devices_online', { count })
  const inMenu = statusBarCount === undefined
  const inventory = cloudWorkStatus?.deviceInventory
  const syncing = inventory === 'syncing'
  const syncFailed = inventory === 'unavailable'
  const statusLabel = inMenu
    ? label
    : t('workbench.sidebar_other_devices_online', { count: statusBarCount })
  const title = inMenu
    ? label
    : syncFailed
      ? statusLabel + ' · ' + t('workbench.sidebar_devices_sync_failed')
      : syncing
        ? statusLabel + ' · ' + t('workbench.cloud_work_syncing')
        : statusLabel
  const openDevice = (device: DeviceInfo) => {
    setOpen(false)
    requestCloudDevice(cloud.serviceKey, device)
    onOpenCloudWork()
  }
  return (
    <Popover modal="trap-focus" open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="unstyled"
            data-testid="sidebar-devices-button"
            className={
              inMenu
                ? 'flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm text-text-primary hover:bg-muted aria-expanded:bg-muted md:min-h-8'
                : cn(STATUS_BAR_TEXT_BUTTON_CLASS, 'tabular-nums')
            }
            aria-label={title}
            tooltip={open || inMenu ? undefined : title}
          />
        }
      >
        {inMenu ? (
          <>
            <MonitorSmartphone aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <ChevronRight className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
          </>
        ) : (
          <>
            <Cloud
              aria-hidden="true"
              className={cn(
                'size-4 shrink-0',
                syncFailed && 'text-destructive',
                syncing && 'motion-safe:animate-pulse'
              )}
            />
            <span className="leading-4">{statusBarCount}</span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent
        side={inMenu ? 'right' : 'top'}
        align={inMenu ? 'end' : 'start'}
        sideOffset={8}
        aria-label={label}
        data-testid="sidebar-devices-popover"
        className={cn(controlPopup, 'w-72 p-2')}
      >
        <h2 className="px-[9px] pb-1.5 pt-[9px] text-xs font-medium text-text-secondary">
          {label}
        </h2>
        {syncFailed && (
          <p className="px-2 pb-1.5 text-xs text-destructive">
            {t('workbench.sidebar_devices_sync_failed')}
          </p>
        )}
        {open && (
          <DeviceList
            devices={devices}
            serviceKey={cloud.serviceKey}
            onOpen={cloudDeviceScope(cloud) ? openDevice : undefined}
          />
        )}
        <hr className="mx-1 my-1 border-border" />
        <Button
          variant="unstyled"
          type="button"
          data-testid="sidebar-devices-add"
          className={cn(rowClass, 'justify-start')}
          onClick={() => {
            setOpen(false)
            onAddDevice()
          }}
        >
          <Plus className="size-4" aria-hidden="true" />
          {t('workbench.cloud_work_add_device')}
        </Button>
        {open && renderEntry(() => setOpen(false), rowClass)}
      </PopoverContent>
    </Popover>
  )
}
