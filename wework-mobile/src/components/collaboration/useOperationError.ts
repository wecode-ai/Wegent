import { useLayoutEffect, useRef } from 'react'
import { showErrorAlert } from '@/services/errorAlerts'

// A failure belongs to the uninterrupted visit that started the operation.
export function useOperationError(active: boolean, owner: object) {
  const current = useRef<((error: unknown, title: string) => void) | undefined>(undefined)
  useLayoutEffect(() => {
    if (!active) return
    let cancel: (() => void) | undefined
    const report = (error: unknown, title: string) => {
      if (current.current === report) cancel = showErrorAlert(error, { title })
    }
    current.current = report
    return () => {
      current.current = undefined
      cancel?.()
    }
  }, [active, owner])
  return () => current.current
}
