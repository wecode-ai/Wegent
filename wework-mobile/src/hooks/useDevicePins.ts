import { useEffect, useState } from 'react'
import { devicePinStore } from '@/services/devicePins'
import { createDevicePinSessions } from '@/services/devicePinSession'
import { showErrorAlert } from '@/services/errorAlerts'

const sessionFor = createDevicePinSessions(devicePinStore)

export function useDevicePins(scope: string) {
  const [state, setState] = useState<{
    scope: string
    pins: ReadonlySet<string>
    toggle: (id: string) => void
  }>()
  useEffect(() => {
    const session = sessionFor(scope)
    return session.subscribe(
      (pins, error) => {
        setState({ scope, pins, toggle: session.toggle })
        if (error) showErrorAlert(error, { title: '无法保存置顶设备' })
      },
      cause => showErrorAlert(cause, { title: '无法读取置顶设备' })
    )
  }, [scope])
  return state?.scope === scope
    ? { ...state, disabled: false }
    : { disabled: true, pins: undefined, toggle: undefined }
}
