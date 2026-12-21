import { Bot, ChevronRight } from 'lucide-react'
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
import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react'

type DeviceAssistantControlsProps = {
  services: WorkbenchServices
  userId: number
  backendUrl: string
  devices: DeviceInfo[]
  locate: (id: string) => (() => void) | undefined
}

export const DeviceAssistantControls = memo(function DeviceAssistantControls(
  props: DeviceAssistantControlsProps
) {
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
})

function AccountDeviceAssistantControls({
  services,
  userId,
  devices,
  locate,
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
  const status = binding?.status
  const choices = useMemo(() => {
    if (
      !status ||
      status === 'active' ||
      status === 'activating' ||
      (status === 'stopped' && target)
    )
      return []
    return [...availableIds].filter(id => status !== 'stopping' || id !== target?.deviceId)
  }, [status, target, availableIds])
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
  const selectDevice = (deviceId: string) => instance.bind({ userId, deviceId, backendUrl })
  const active = binding.status === 'active' && target && !busy
  const jump = target && locate(target.deviceId)
  const heading = (
    <div className="flex flex-wrap items-center gap-2">
      {t('standIn.instance.device_controls')}
      {active && (
        <span
          role="status"
          className="inline-flex items-center gap-1.5 text-xs font-normal text-success"
          data-testid={'stand-in-device-active-' + target.deviceId}
        >
          <span className="size-1.5 rounded-full bg-success" aria-hidden />
          {t('workbench.cloud_work_running')}
        </span>
      )}
    </div>
  )
  const deviceLabel = target && (
    <span className="block truncate">
      {t('workbench.cloud_work_execution_device', { name: deviceName(target.deviceId) })}
    </span>
  )
  const location = jump ? (
    <Button
      type="button"
      variant="unstyled"
      className="inline-flex max-w-full items-center gap-1 rounded hover:text-text-primary"
      data-testid="stand-in-device-locate"
      onClick={jump}
    >
      {deviceLabel}
      <ChevronRight className="size-3 shrink-0" aria-hidden />
    </Button>
  ) : (
    deviceLabel
  )
  return (
    <SettingsGroup className="flex items-center gap-3 divide-y-0 border-focus/15 bg-focus/[0.035] px-4 py-3">
      <span
        aria-hidden
        className="hidden size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-background text-focus md:flex"
      >
        <Bot className="size-6" />
      </span>
      <SettingsRow
        data-testid="stand-in-device-controls"
        label={heading}
        className="min-w-0 flex-1 gap-3 px-0 py-0 [&>div:last-child]:flex-wrap"
        description={
          <>
            {location}
            {binding.status === 'stopping' && (
              <p role="status" data-testid="stand-in-device-stopping">
                {t(busy ? 'standIn.instance.stopping' : 'standIn.instance.stop_pending')}
              </p>
            )}
            {instance.error && <p role="alert">{instance.error}</p>}
          </>
        }
      >
        {binding.status === 'stopped' && target ? (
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
          </div>
        ) : null}
        {canStop && (
          <Button
            variant="outline"
            size="sm"
            className="h-auto whitespace-normal border-destructive/20 text-destructive hover:bg-destructive/5 hover:text-destructive"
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
        {choices.map(id => (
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
