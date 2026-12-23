import { useEffect, useState } from 'react'
import { devicePinStore } from '@/services/devicePins'
import { showErrorAlert } from '@/services/errorAlerts'

export function useDevicePins(scope: string) {
  const [pins, setPins] = useState<ReadonlySet<string>>()
  const [toggle, setToggle] = useState<(id: string) => void>()
  useEffect(() => {
    let active = true
    devicePinStore(scope).then(
      store => {
        if (!active) return
        let saved = store.pins
        let latest = saved
        let writing = false
        const flush = async () => {
          if (writing) return
          writing = true
          while (saved !== latest) {
            const snapshot = latest
            try {
              await store.save(snapshot)
              saved = snapshot
            } catch (cause) {
              if (latest !== snapshot) continue
              latest = saved
              if (active) {
                setPins(saved)
                showErrorAlert(cause, { title: '无法保存置顶设备' })
              }
            }
          }
          writing = false
        }
        setPins(saved)
        setToggle(() => (id: string) => {
          latest = new Set(latest)
          if (!latest.delete(id)) latest.add(id)
          setPins(latest)
          void flush()
        })
      },
      cause => {
        if (active) showErrorAlert(cause, { title: '无法读取置顶设备' })
      }
    )
    return () => {
      active = false
    }
  }, [scope])
  return { pins, toggle, disabled: !toggle }
}
