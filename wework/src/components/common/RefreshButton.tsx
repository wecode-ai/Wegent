import { cn } from '@/lib/utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useTransientFlag } from './transientFeedback'

interface RefreshButtonProps {
  testId: string
  label: string
  className: string
  disabled?: boolean
  loading?: boolean
  onRefresh?: () => void | Promise<void>
}

export function RefreshButton({
  testId,
  label,
  className,
  disabled,
  loading = false,
  onRefresh,
}: RefreshButtonProps) {
  const [pending, setPending] = useState(false)
  // Leave time for one full 520ms turn even on an immediate response.
  const [feedback, showFeedback] = useTransientFlag(540)
  const busy = pending || loading
  const spinning = busy || feedback
  const refresh = async () => {
    if (!onRefresh || busy || disabled) return
    showFeedback()
    const request = onRefresh()
    if (!request) return
    setPending(true)
    try {
      await request
    } finally {
      setPending(false)
    }
  }
  return (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid={testId}
      aria-label={label}
      aria-busy={busy}
      className={cn(className, spinning && 'bg-muted text-text-primary disabled:opacity-100')}
      disabled={disabled || !onRefresh || busy}
      onClick={refresh}
    >
      <RefreshCw
        aria-hidden="true"
        className={cn(
          'h-4 w-4',
          spinning && 'motion-safe:animate-[spin_520ms_cubic-bezier(0.35,0,0.25,1)_infinite]'
        )}
      />
    </ControlButton>
  )
}
