import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import type { StandInBindingTarget } from '@/api/standIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { SettingsGroup, SettingsRow } from '@/components/settings/settings-ui'
import { availableStandInDevices } from '@/features/todo/standInDevices'
import { StandInStoppedRecovery } from '@/features/todo/StandInStoppedRecovery'
import { useStandInInstance } from '@/features/todo/useStandInInstance'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import type { DeviceInfo } from '@/types/api'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'

type DeviceAssistantControlsProps = {
  services: WorkbenchServices
  userId: number
  backendUrl: string
  devices: DeviceInfo[]
}

export function DeviceAssistantControls(props: DeviceAssistantControlsProps) {
  const { services, userId, backendUrl } = props
  const { t } = useTranslation('common')
  const api = services.personalAssistantAccountApi
  const resource = useMemo(
    () =>
      createAsyncResource(
        JSON.stringify([userId, backendUrl]),
        async signal => api?.get(signal) ?? null
      ),
    [api, userId, backendUrl]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const publishAccount = useCallback(
    (account: PersonalAssistantAccount) => resource.update(() => account),
    [resource]
  )
  const readAccount = useCallback(() => resource.getSnapshot().data ?? undefined, [resource])
  if (snapshot.error) {
    return (
      <SettingsGroup>
        <SettingsRow
          label={t('standIn.instance.device_controls')}
          description={getStandInErrorMessage(snapshot.error, 'load_cloud_assistant_failed')}
        >
          <Button
            variant="outline"
            data-testid="stand-in-device-controls-retry"
            onClick={() => void resource.reload()}
          >
            {t('standIn.reload')}
          </Button>
        </SettingsRow>
      </SettingsGroup>
    )
  }
  return snapshot.data ? (
    <AccountDeviceAssistantControls
      key={JSON.stringify([userId, backendUrl])}
      {...props}
      account={snapshot.data}
      publishAccount={publishAccount}
      readAccount={readAccount}
    />
  ) : null
}

function AccountDeviceAssistantControls({
  services,
  userId,
  devices,
  backendUrl,
  account,
  publishAccount,
  readAccount,
}: DeviceAssistantControlsProps & {
  account: PersonalAssistantAccount
  publishAccount(account: PersonalAssistantAccount): void
  readAccount(): PersonalAssistantAccount | undefined
}) {
  const { t } = useTranslation('common')
  const instance = useStandInInstance(services, userId, devices, true, true, backendUrl, {
    account,
    publishAccount,
    readAccount,
    accountNavigationOnly: true,
  })
  const [confirmation, setConfirmation] = useState<{
    target: StandInBindingTarget
    version: number
  } | null>(null)
  const { binding, busy, localDeviceId } = instance
  const target = binding?.target
  const names = useMemo(() => new Map(devices.map(row => [row.device_id, row.name])), [devices])
  // The current installation may use a private device ID absent from the cloud catalog.
  const deviceName = (id: string) =>
    names.get(id) ?? (id === localDeviceId ? t('standIn.account_local_profile') : id)
  const available = useMemo(() => availableStandInDevices(devices), [devices])
  const availableIds = useMemo(
    () => new Set([localDeviceId, ...available.map(row => row.device_id)].filter(Boolean)),
    [available, localDeviceId]
  )
  if (!binding) {
    return instance.error ? (
      <SettingsGroup>
        <SettingsRow label={t('standIn.instance.device_controls')} description={instance.error}>
          <Button
            variant="outline"
            data-testid="stand-in-device-binding-retry"
            onClick={() => void instance.reload()}
          >
            {t('standIn.reload')}
          </Button>
        </SettingsRow>
      </SettingsGroup>
    ) : null
  }
  const canStop = target && ['active', 'stopping', 'unavailable'].includes(binding.status)
  const choices = [...availableIds].filter(
    id => binding.status !== 'stopping' || id !== target?.deviceId
  )
  const selectDevice = (deviceId: string) => instance.bind({ userId, deviceId, backendUrl })
  if (binding.status === 'stopped' && target) {
    return (
      <SettingsGroup>
        <SettingsRow
          data-testid="stand-in-device-controls"
          label={t('standIn.instance.device_controls')}
          description={deviceName(target.deviceId)}
        >
          <div data-testid="stand-in-device-stopped">
            <StandInStoppedRecovery
              key={target.deviceId}
              userId={userId}
              deviceId={target.deviceId}
              originalDeviceName={deviceName(target.deviceId)}
              localDeviceId={localDeviceId}
              availableDevices={available}
              availableDeviceIds={availableIds}
              busy={busy}
              onBind={selectDevice}
            />
            {instance.error && <p role="alert">{instance.error}</p>}
          </div>
        </SettingsRow>
      </SettingsGroup>
    )
  }
  const canChoose = binding.status !== 'active' && binding.status !== 'activating'
  return (
    <SettingsGroup>
      <SettingsRow
        data-testid="stand-in-device-controls"
        label={t('standIn.instance.device_controls')}
        description={
          <>
            {target && <div>{deviceName(target.deviceId)}</div>}
            {binding.status === 'active' && target && !busy && (
              <p role="status" data-testid={`stand-in-device-active-${target.deviceId}`}>
                {t('standIn.instance.device_active')}
              </p>
            )}
            {binding.status === 'stopping' && (
              <p role="status" data-testid="stand-in-device-stopping">
                {t(busy ? 'standIn.instance.stopping' : 'standIn.instance.stop_pending')}
              </p>
            )}
            {instance.error && <p role="alert">{instance.error}</p>}
          </>
        }
      >
        {canStop && (
          <Button
            variant="outline"
            data-testid="stand-in-instance-stop"
            disabled={busy}
            onClick={() => setConfirmation({ target, version: binding.version })}
          >
            {t(
              binding.status === 'stopping'
                ? 'standIn.instance.retry_stop'
                : 'standIn.instance.stop_device'
            )}
          </Button>
        )}
        {canChoose &&
          choices.map(id => (
            <Button
              key={id}
              variant="outline"
              data-testid={`stand-in-instance-bind-${userId}-${id}`}
              disabled={busy}
              onClick={() => {
                void selectDevice(id).catch(cause => {
                  console.warn('[Wework] Failed to select the assistant execution device', {
                    code: cause instanceof Error ? cause.name : 'unknown',
                  })
                })
              }}
            >
              {id === target?.deviceId
                ? t('standIn.instance.resume_device')
                : t('standIn.instance.use_device', { device: deviceName(id) })}
            </Button>
          ))}
      </SettingsRow>
      <ConfirmDialog
        open={confirmation !== null}
        title={t('standIn.instance.stop_named_device', {
          device: confirmation ? deviceName(confirmation.target.deviceId) : '',
        })}
        description={t('standIn.instance.stop_description')}
        cancelLabel={t('standIn.cancel')}
        confirmLabel={t('standIn.instance.stop_device')}
        confirmTestId="stand-in-instance-stop-confirm"
        cancelTestId="stand-in-instance-stop-cancel"
        pending={busy}
        destructive
        onClose={() => setConfirmation(null)}
        onConfirm={() => {
          if (!confirmation) return
          setConfirmation(null)
          void instance.stop(confirmation.target, confirmation.version)
        }}
      />
    </SettingsGroup>
  )
}
