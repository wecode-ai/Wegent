import { useEffect, useLayoutEffect, useRef } from 'react'
import type { PendingSignals } from '@/domain/pendingSignals'
import type { DeviceInfo, RuntimeWorkListResponse } from '@/types/runtime'
import { mobileTelemetry } from './mobileTelemetry'
import { MobileTaskTelemetryObserver } from './mobileTaskTelemetryObserver'

export function useMobileTaskTelemetry({
  signals,
  work,
  taskRunningByKey,
  devices,
}: {
  signals: PendingSignals
  work: RuntimeWorkListResponse
  taskRunningByKey: ReadonlyMap<string, boolean>
  devices: DeviceInfo[]
}): void {
  const observer = useRef<MobileTaskTelemetryObserver | null>(null)
  observer.current ??= new MobileTaskTelemetryObserver(mobileTelemetry.track.bind(mobileTelemetry))

  useLayoutEffect(
    () =>
      signals.subscribeHiddenStop((address, status) =>
        observer.current?.observeHiddenStop(address, devices, status)
      ),
    [signals, devices]
  )

  useEffect(() => {
    observer.current?.observe({ work, taskRunningByKey, devices })
  }, [devices, taskRunningByKey, work])
}
