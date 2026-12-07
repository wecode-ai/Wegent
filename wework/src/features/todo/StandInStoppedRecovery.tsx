import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/api'
import { useState, type ReactNode } from 'react'
import { StandInDeviceSelect } from './StandInDeviceSelect'

export function StandInStoppedRecovery({
  userId,
  deviceId,
  localDeviceId,
  availableDevices,
  busy,
  onBind,
  children,
}: {
  userId: number
  deviceId: string
  localDeviceId: string
  availableDevices: DeviceInfo[]
  busy: boolean
  onBind(deviceId: string): Promise<void>
  children?: ReactNode
}) {
  const { t } = useTranslation('common')
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>()
  const canBind = (id: string) =>
    Boolean(
      id && (id === localDeviceId || availableDevices.some(device => device.device_id === id))
    )
  const recoveryDeviceId = selectedDeviceId && canBind(selectedDeviceId) ? selectedDeviceId : ''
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
              disabled={busy || (!localDeviceId && !availableDevices.length)}
              onClick={() => setSelectedDeviceId(deviceId)}
            >
              {t('standIn.instance.resume')}
            </Button>
          )}
        </div>
        {selectedDeviceId !== undefined && (
          <div className="flex flex-wrap items-center gap-2">
            <StandInDeviceSelect
              value={recoveryDeviceId}
              currentDeviceId={localDeviceId}
              devices={availableDevices}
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
              data-testid={`stand-in-instance-bind-${userId}-${recoveryDeviceId || 'none'}`}
              disabled={busy || !recoveryDeviceId}
              onClick={() => {
                if (!recoveryDeviceId) return
                void onBind(recoveryDeviceId).then(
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
