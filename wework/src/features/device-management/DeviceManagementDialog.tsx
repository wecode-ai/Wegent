import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { PluginDevicePicker } from './PluginDevicePicker'
import { useDeviceDirectoryRefresh, usePluginDeviceSelection } from './usePluginDeviceSelection'
import { Button } from '@wegent/collaboration/markdown/Button'
import { X } from 'lucide-react'
import { useRef, useState } from 'react'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import { projectEditingDeviceRevision } from '@/lib/project-editing-capabilities'
import { DeviceConnections } from './DeviceConnections'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { DeviceInventory } from './DeviceInventory'
import type { SyncReview } from './AccountPlugins'

import { isDeviceReachable, useDeviceSections, type Section } from './useDeviceSections'

interface Props {
  initialSection?: Section
  onClose(): void
}

export default function DeviceManagementDialog(props: Props) {
  const { state } = useWorkbench()
  const connection = useOptionalCloudConnection()
  return (
    <ManagementSession key={resolveWorkbenchOwnership(connection, state.user).key} {...props} />
  )
}

function ManagementSession({ initialSection = 'plugins', onClose }: Props) {
  const { t } = useTranslation('common')
  const { services } = useWorkbench()
  const { directory, target, device, access } = usePluginDeviceSelection()
  const { sections } = useDeviceSections()
  const [selected, setSection] = useState<Section>(initialSection)
  const reviewRef = useRef<SyncReview>(null)
  const dismiss = () => (reviewRef.current?.cancel ?? onClose)()
  const section = sections.find(option => option.value === selected)?.value ?? 'plugins'
  const { refreshing, failed, refresh } = useDeviceDirectoryRefresh(target)
  const name =
    device &&
    getWorkbenchDeviceDisplayName(device, device.device_id, t('workbench.cloud_work_this_computer'))
  const title = t('workbench.device_management_title')
  const close = t('common.close')
  const reachable = isDeviceReachable(access)
  return (
    <DialogSurface
      inline={false}
      onClose={dismiss}
      onOutsidePress={onClose}
      render={
        <div
          aria-label={title}
          data-testid="device-management-dialog"
          className="z-modal flex h-[38rem] w-[calc(100%_-_2rem)] max-w-2xl flex-col overflow-y-auto rounded-[20px] border border-border bg-popover text-text-primary shadow-[0_0_0_100vmax_rgb(0_0_0_/_0.16),0_8px_24px_rgb(0_0_0_/_0.12)]"
        />
      }
    >
      <div className="flex shrink-0 flex-col gap-3 px-5 pt-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="heading-dialog">{title}</h2>
          <IconButton
            aria-label={close}
            tooltip={close}
            data-testid="device-management-close"
            onClick={onClose}
          >
            <X className="size-4" aria-hidden />
          </IconButton>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <PluginDevicePicker />
          {target && (
            <div className="flex min-w-0 flex-1 basis-36 items-center gap-1.5 text-xs text-text-secondary">
              <span className="shrink-0">{t('workbench.cloud_work_device_id')}</span>
              <span
                data-testid="device-management-identity"
                className="truncate select-all"
                title={target.device_id}
              >
                {target.device_id}
              </span>
            </div>
          )}
        </div>
        <div className="overflow-x-auto">
          <SegmentedControl<Section>
            label={title}
            value={section}
            onChange={setSection}
            className="w-max min-w-full md:w-max"
            options={sections}
          />
        </div>
      </div>
      <div
        className="min-h-36 flex-1 overflow-y-auto px-5 py-4 [scrollbar-gutter:stable] [@media(max-height:480px)]:flex-none [@media(max-height:480px)]:overflow-visible"
        key={JSON.stringify([
          device?.id,
          projectEditingDeviceRevision(device ?? null),
          access,
          directory.localDeviceId,
        ])}
      >
        {!reachable || !device || !services ? (
          <div
            className="space-y-3 text-sm text-text-secondary"
            data-testid={`device-management-${access}`}
          >
            <p role="status">
              {access === 'restricted'
                ? t('workbench.device_management_restricted')
                : access === 'offline'
                  ? t('workbench.device_management_offline')
                  : t('workbench.device_management_unavailable')}
            </p>
            {failed && <p role="alert">{t('workbench.cloud_work_computers_load_failed')}</p>}
            <Button
              variant="outline"
              size="sm"
              data-testid="device-management-refresh"
              disabled={refreshing}
              onClick={refresh}
            >
              {refreshing ? t('common.loading') : t('common.refresh')}
            </Button>
          </div>
        ) : section === 'auth' ? (
          services.standInApi ? (
            <DeviceConnections
              api={services.standInApi}
              deviceId={device.device_id}
              localDeviceId={directory.localDeviceId}
              deviceName={name || device.device_id}
            />
          ) : (
            <p role="status">{t('workbench.device_management_unavailable')}</p>
          )
        ) : (
          <DeviceInventory
            section={section}
            services={services}
            device={device}
            access={access}
            reviewRef={reviewRef}
          />
        )}
      </div>
    </DialogSurface>
  )
}
