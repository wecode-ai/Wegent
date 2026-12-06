import { useRef, useState } from 'react'
import { useDeadlineExpired } from './clock'

const COPIED_FEEDBACK_DURATION_MS = 1500

export type CopyFeedbackStatus = 'idle' | 'copied' | 'failed'

/** Persistent copy controls keep failures visible and expire only success feedback. */
export function useCopyFeedback(copyText: (text: string) => Promise<unknown>) {
  const [receipt, setReceipt] = useState<{
    status: Exclude<CopyFeedbackStatus, 'idle'>
    deadline?: number
  } | null>(null)
  const copiedExpired = useDeadlineExpired(receipt?.deadline)
  const status: CopyFeedbackStatus = copiedExpired
    ? 'idle'
    : (receipt?.status ?? 'idle')
  const request = useRef(0)

  const copy = async (text: string) => {
    if (!text.trim()) return false
    const current = ++request.current
    try {
      await copyText(text)
      if (current === request.current) {
        setReceipt({
          status: 'copied',
          deadline: Date.now() + COPIED_FEEDBACK_DURATION_MS,
        })
      }
      return true
    } catch (error) {
      if (current === request.current) setReceipt({ status: 'failed' })
      throw error
    }
  }

  return { status, copy }
}
