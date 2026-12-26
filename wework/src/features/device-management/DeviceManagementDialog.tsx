import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Cloud, Monitor, Server, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import { projectEditingDeviceRevision } from '@/lib/project-editing-capabilities'
import type { DeviceInfo } from '@/types/api'
import { DeviceConnections } from './DeviceConnections'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { DeviceInventory } from './DeviceInventory'
import { managementDirectory } from './deviceManagement'

type Section = 'plugins' | 'auth' | 'skills'
interface Props {
  registration?: DeviceInfo
  onClose(): void
}

export default function DeviceManagementDialog(props: Props) {
  const { services, state } = useWorkbench()
  const connection = useOptionalCloudConnection()
  return (
    <ManagementSession
      key={resolveWorkbenchOwnership(connection, state.user).key}
      {...props}
      devices={state.devices}
      services={services}
    />
  )
}

function ManagementSession({
  registration,
  onClose,
  devices,
  services,
}: Props & Pick<ReturnType<typeof useWorkbench>, 'services'> & { devices: DeviceInfo[] }) {
  const { t } = useTranslation('common')
  const { refreshDevices } = useWorkbench()
  const directory = useMemo(
    () => managementDirectory(devices, registration),
    [devices, registration]
  )
  const [target, setTarget] = useState(directory.initial)
  const [section, setSection] = useState<Section>('plugins')
  const [refresh, setRefresh] = useState<'idle' | 'loading' | 'error'>('idle')
  const options = useMemo(
    () =>
      Array.from(directory.byId.values(), device => {
        const kind = device.device_type
        const Icon = kind === 'cloud' ? Cloud : kind === 'remote' ? Server : Monitor
        const label = getWorkbenchDeviceDisplayName(
          device,
          device.device_id,
          t('workbench.cloud_work_this_computer')
        )
        return {
          value: device.device_id,
          label,
          description: device.device_id,
          icon: <Icon aria-hidden className="size-4 shrink-0 text-text-secondary" />,
        }
      }),
    [directory, t]
  )
  const access = target ? directory.access(target) : 'unavailable'
  const device = target && directory.byId.get(target.device_id)
  const name =
    device &&
    getWorkbenchDeviceDisplayName(device, device.device_id, t('workbench.cloud_work_this_computer'))
  const kind = device?.device_type
  const kindLabel =
    kind === 'cloud'
      ? t('workbench.environment_cloud_device')
      : kind === 'remote'
        ? t('workbench.cloud_work_remote')
        : kind === 'local'
          ? t('workbench.cloud_work_this_computer')
          : t('workbench.cloud_work_computer')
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
          className="z-modal flex w-[calc(100%_-_2rem)] max-w-2xl flex-col overflow-y-auto rounded-[20px] border border-border bg-popover text-text-primary shadow-xl"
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
          <SelectField
            className="min-w-0 max-w-full basis-full md:max-w-xs md:flex-1"
            value={target?.device_id ?? ''}
            options={options}
            accessibleLabel={t('workbench.device_management_target')}
            placeholder={t('workbench.device_management_target')}
            triggerContent={
              <span className="truncate">
                {name || target?.name || t('workbench.device_management_target')}
              </span>
            }
            testId="device-management-select"
            onChange={id => setTarget(directory.byId.get(id))}
          />
          {device && (
            <span className="text-sm text-text-secondary">
              {kindLabel} · {t(`workbench.connection_status_${device.status}`)}
            </span>
          )}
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
          value={section}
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
