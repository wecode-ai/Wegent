import { useEffect, useMemo, useState } from 'react'
import { recordMobileDiagnosticFailure } from '@/services/mobileDiagnostics'
import type { ReplyPredictionTarget } from '@/services/replyPredictions'
import { useReplyPredictionPreference } from './useReplyPredictionPreference'

export function useReplyPrediction(
  source: ReplyPredictionTarget | null | undefined,
  visible: boolean
) {
  const { enabled } = useReplyPredictionPreference(Boolean(source && visible))
  // Repeated lifecycle snapshots can replace the address without changing the turn.
  const binding = useMemo(
    () =>
      enabled && source
        ? {
            target: source,
            controller: null as AbortController | null,
          }
        : null,
    [source?.owner, source?.key, enabled]
  )
  const [result, setResult] = useState<{ binding: typeof binding; text: string | null }>()
  useEffect(
    () => () => {
      binding?.controller?.abort()
      if (binding) binding.controller = null
    },
    [binding]
  )
  useEffect(() => {
    if (!binding || binding.controller || !visible) return
    const controller = new AbortController()
    binding.controller = controller
    const { signal } = controller
    const timeout = setTimeout(() => {
      controller.abort()
      setResult({ binding, text: null })
    }, 30_000)
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
    void binding.target
      .request(signal)
      .then(
        text => {
          if (!signal.aborted) setResult({ binding, text })
        },
        error => {
          if (signal.aborted) return
          recordMobileDiagnosticFailure('Reply prediction unavailable', error)
          setResult({ binding, text: null })
        }
      )
      .finally(() => clearTimeout(timeout))
  }, [binding, visible])
  if (!visible || !binding) return null
  if (result?.binding !== binding) return { pending: true, text: null }
  return {
    pending: false,
    text: result.text,
    accept() {
      binding.target.accept()
      setResult({ binding, text: null })
    },
  }
}
