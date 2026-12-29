import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlMenuOption, controlPopup } from '@wegent/collaboration/controls/recipes'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Cloud, Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { CloudWorkStatus } from '@/types/workbench'
import { requestCloudDevice } from './cloudDeviceNavigation'
import { CloudWorkPagination } from './CloudWorkPagination'
import { pageFor } from './cloudWorkInventory'

type OpenDevice = (device: DeviceInfo) => void

function DeviceStatusRow({ device, onOpen }: { device: DeviceInfo; onOpen?: OpenDevice }) {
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
  const status = {
    online: t('workbench.connection_status_online'),
    busy: t('workbench.connection_status_busy'),
    offline: t('workbench.connection_status_offline'),
  }[device.status]
  return (
    <div>
      <Button
        variant="unstyled"
        type="button"
        className={cn(controlMenuOption, 'flex w-full items-center gap-2 px-2')}
        data-testid="sidebar-device-details"
        aria-expanded={onOpen ? undefined : expanded}
        onClick={() => (onOpen ? onOpen(device) : setExpanded(!expanded))}
      >
        <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
          <span
            className={cn(
              'size-1.5 rounded-full',
              device.status === 'busy'
                ? 'bg-warning'
                : device.status === 'online'
                  ? 'bg-success'
                  : 'bg-text-muted'
            )}
          />
        </span>
        <span className="min-w-0 flex-1 truncate text-left">
          {!name || name === device.device_id ? kind : name}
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

function DeviceList({ devices, onOpen }: { devices: DeviceInfo[]; onOpen?: OpenDevice }) {
  const { t } = useTranslation('common')
  const [requested, setPage] = useState(0)
  const { page, pages, rows } = pageFor(requested, devices)
  if (requested !== page) setPage(page)
  return (
    <>
      {rows.map(device => (
        <DeviceStatusRow key={device.device_id} device={device} onOpen={onOpen} />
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
  cloudWorkStatus,
  onAddDevice,
  onOpenCloudWork,
  renderEntry,
}: {
  devices: DeviceInfo[]
  count: number
  cloudWorkStatus?: CloudWorkStatus
  onAddDevice: () => void
  onOpenCloudWork: () => void
  renderEntry: (close: () => void) => ReactNode
}) {
  const { t } = useTranslation('common')
  const cloud = useOptionalCloudConnection()
  const [open, setOpen] = useState(false)
  const label = t('workbench.sidebar_devices_online', { count })
  const unavailable =
    cloud.status === 'expired' ||
    cloud.status === 'error' ||
    (cloud.isConnected && cloudWorkStatus?.availability === 'unavailable')
  const openDevice = (device: DeviceInfo) => {
    setOpen(false)
    requestCloudDevice(cloud.serviceKey, device)
    onOpenCloudWork()
  }
  const syncing = cloud.isConnected && cloudWorkStatus?.availability === 'syncing'
  const title = unavailable
    ? label + ' · ' + t('workbench.cloud_work_error_title')
    : syncing
      ? label + ' · ' + t('workbench.cloud_work_syncing')
      : label
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="unstyled"
            data-testid="sidebar-devices-button"
            className="flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-1 text-sm tabular-nums text-text-secondary hover:bg-sidebar-hover hover:text-text-primary aria-expanded:bg-sidebar-hover keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus md:h-7"
            aria-label={title}
            tooltip={title}
          />
        }
      >
        <Cloud
          aria-hidden="true"
          className={cn(
            'size-4',
            unavailable && 'text-destructive',
            syncing && 'motion-safe:animate-pulse'
          )}
        />
        {count}
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        aria-label={label}
        data-testid="sidebar-devices-popover"
        className={cn(controlPopup, 'w-72 p-2')}
      >
        <h2 className="px-2 pb-1 pt-1 text-xs font-medium text-text-secondary">{label}</h2>
        {open && (
          <DeviceList
            devices={devices}
            onOpen={cloud.isConnected && !unavailable ? openDevice : undefined}
          />
        )}
        <hr className="mx-1 my-1 border-border" />
        <Button
          variant="unstyled"
          type="button"
          data-testid="sidebar-devices-add"
          className={cn(controlMenuOption, 'flex w-full items-center justify-start gap-2 px-2')}
          onClick={() => {
            setOpen(false)
            onAddDevice()
          }}
        >
          <Plus className="size-4" aria-hidden="true" />
          {t('workbench.cloud_work_add_device')}
        </Button>
        {open && renderEntry(() => setOpen(false))}
      </PopoverContent>
    </Popover>
  )
}
