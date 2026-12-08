import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/api'
import { useState, type ReactNode } from 'react'
import { StandInDeviceSelect } from './StandInDeviceSelect'

export function StandInStoppedRecovery({
  userId,
  deviceId,
  originalDeviceName = deviceId,
  localDeviceId,
  availableDevices,
  availableDeviceIds,
  busy,
  onBind,
  children,
}: {
  userId: number
  deviceId: string
  originalDeviceName?: string
  localDeviceId: string
  availableDevices: DeviceInfo[]
  availableDeviceIds: ReadonlySet<string>
  busy: boolean
  onBind(deviceId: string): Promise<void>
  children?: ReactNode
}) {
  const { t } = useTranslation('common')
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>()
  const unavailableDevice = availableDeviceIds.has(deviceId)
    ? undefined
    : {
        id: deviceId,
        label: t('standIn.instance.recovery_device_unavailable', { name: originalDeviceName }),
      }
  return (
    <div
      className="shrink-0 border-t border-border px-5 py-3"
      data-testid="stand-in-instance-stopped"
    >
      <div className="mx-auto max-w-3xl space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-sm font-medium">
            {t('standIn.instance.stopped')}
          </p>
          {selectedDeviceId === undefined && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-8"
              data-testid="stand-in-instance-resume"
              disabled={busy || !availableDeviceIds.size}
              onClick={() => setSelectedDeviceId(deviceId)}
            >
              {t('standIn.instance.resume')}
            </Button>
          )}
        </div>
        {selectedDeviceId !== undefined && (
          <div className="flex flex-wrap items-center gap-2">
            <StandInDeviceSelect
              value={selectedDeviceId}
              currentDeviceId={localDeviceId}
              devices={availableDevices}
              unavailableDevice={unavailableDevice}
              disabled={busy}
              onChange={setSelectedDeviceId}
              testId="stand-in-instance-recovery-device"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 md:min-h-8"
              data-testid="stand-in-instance-recovery-cancel"
              disabled={busy}
              onClick={() => setSelectedDeviceId(undefined)}
            >
              {t('standIn.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-8"
              data-testid={`stand-in-instance-bind-${userId}-${selectedDeviceId}`}
              disabled={busy || !availableDeviceIds.has(selectedDeviceId)}
              onClick={() => {
                if (!availableDeviceIds.has(selectedDeviceId)) return
                void onBind(selectedDeviceId).then(
                  () => setSelectedDeviceId(undefined),
                  () => {}
                )
              }}
            >
              {t('standIn.instance.confirm_resume')}
            </Button>
          </div>
        )}
        {children}
      </div>
    </div>
  )
}
