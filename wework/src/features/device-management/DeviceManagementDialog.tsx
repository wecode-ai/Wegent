import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { PluginDevicePicker } from './PluginDevicePicker'
import { usePluginDeviceSelection } from './usePluginDeviceSelection'
import { Button } from '@wegent/collaboration/markdown/Button'
import { X } from 'lucide-react'
import { useState } from 'react'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import { projectEditingDeviceRevision } from '@/lib/project-editing-capabilities'
import { DeviceConnections } from './DeviceConnections'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { DeviceInventory } from './DeviceInventory'

type Section = 'plugins' | 'auth' | 'skills'
interface Props {
  initialSection?: Section | 'sync'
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
  const { services, refreshDevices } = useWorkbench()
  const { directory, target, device, access } = usePluginDeviceSelection()
  const [section, setSection] = useState<Section | 'sync'>(initialSection)
  const [refresh, setRefresh] = useState<'idle' | 'loading' | 'error'>('idle')
  const name =
    device &&
    getWorkbenchDeviceDisplayName(device, device.device_id, t('workbench.cloud_work_this_computer'))
  const title = t('workbench.device_management_title')
  const close = t('common.close')
  const refreshDirectory = async () => {
    setRefresh('loading')
    try {
      await refreshDevices()
      setRefresh('idle')
    } catch {
      setRefresh('error')
    }
  }
  const reachable = access === 'peer' || access === 'local' || access === 'remote'
  return (
    <DialogSurface
      inline={false}
      onClose={onClose}
      onOutsidePress={onClose}
      render={
        <div
          aria-label={title}
          data-testid="device-management-dialog"
          className="z-modal flex w-[calc(100%_-_2rem)] max-w-2xl flex-col overflow-y-auto rounded-[20px] border border-border bg-popover text-text-primary shadow-xl has-[>.device-sync-confirmation]:max-w-[420px] [&:has(>.device-sync-confirmation)>div]:hidden"
        />
      }
    >
      <div className="flex shrink-0 flex-col gap-3 border-b border-border p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-heading-sm font-medium">{title}</h2>
          <IconButton
            aria-label={close}
            tooltip={close}
            data-testid="device-management-close"
            onClick={onClose}
          >
            <X className="size-4" aria-hidden />
          </IconButton>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <PluginDevicePicker inDialog />
        </div>
        {target && (
          <div
            data-testid="device-management-identity"
            className="select-text break-all text-xs text-text-secondary"
          >
            {target.device_id}
          </div>
        )}
        <SegmentedControl<Section>
          label={title}
          value={section === 'sync' ? 'plugins' : section}
          onChange={setSection}
          className="md:w-full"
          options={[
            {
              value: 'plugins',
              label: t('workbench.device_management_plugins'),
              testId: 'device-management-tab-plugins',
            },
            {
              value: 'auth',
              label: t('workbench.device_management_auth'),
              testId: 'device-management-tab-auth',
            },
            {
              value: 'skills',
              label: t('workbench.device_management_skills'),
              testId: 'device-management-tab-skills',
            },
          ]}
        />
      </div>
      <div
        className="min-h-36 overflow-y-auto px-5 py-4 [scrollbar-gutter:stable] [@media(max-height:480px)]:shrink-0 [@media(max-height:480px)]:overflow-visible"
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
            {refresh === 'error' && (
              <p role="alert">{t('workbench.cloud_work_computers_load_failed')}</p>
            )}
            <Button
              variant="outline"
              size="sm"
              data-testid="device-management-refresh"
              disabled={refresh === 'loading'}
              onClick={() => void refreshDirectory()}
            >
              {refresh === 'loading' ? t('common.loading') : t('common.refresh')}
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
          <DeviceInventory section={section} services={services} device={device} access={access} />
        )}
      </div>
    </DialogSurface>
  )
}
