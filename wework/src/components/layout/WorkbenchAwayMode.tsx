import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Check, CircleAlert, Coffee, LoaderCircle } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { useTranslation } from '@/hooks/useTranslation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { cn } from '@/lib/utils'
import { STATUS_BAR_TEXT_BUTTON_CLASS } from './paneHeaderStyles'

const awayMode = createAsyncResource(
  'desktop/away-mode',
  signal => invokeDesktopHost<boolean>('awayMode.get', {}, signal),
  { refreshOnSubscribe: true }
)

function subscribe(listener: () => void) {
  const disconnect = subscribeDesktopHostEvents(({ type, payload }) => {
    const { enabled } = payload
    if (type === 'awayMode.changed' && typeof enabled === 'boolean') awayMode.update(() => enabled)
  })
  const release = awayMode.subscribe(listener)
  return () => {
    disconnect()
    release()
  }
}

export function WorkbenchAwayMode() {
  return isElectronRuntime() ? <AwayModeButton /> : null
}

function AwayModeButton() {
  const { t } = useTranslation('common')
  const { data: enabled, status } = useSyncExternalStore(subscribe, awayMode.getSnapshot)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const busy = saving || status === 'loading' || status === 'idle'
  const error = failed || status === 'error'
  const label = t('workbench.away_mode')
  const hint = error
    ? t('workbench.away_mode_error')
    : enabled
      ? t('workbench.away_mode_exit')
      : t('workbench.away_mode_enter')
  const toggle = async () => {
    setFailed(false)
    if (enabled === undefined) return awayMode.reload()
    setSaving(true)
    try {
      const before = awayMode.getSnapshot()
      const applied = await invokeDesktopHost<boolean>('awayMode.set', { enabled: !enabled })
      if (before === awayMode.getSnapshot()) awayMode.update(() => applied)
    } catch (cause) {
      console.error('[Wework] Failed to change away mode', cause)
      setFailed(true)
      await awayMode.reload()
    } finally {
      setSaving(false)
    }
  }
  const Icon = busy ? LoaderCircle : error ? CircleAlert : Coffee
  return (
    <Button
      type="button"
      variant="unstyled"
      data-testid="workbench-away-mode"
      aria-label={label}
      aria-pressed={enabled}
      aria-busy={busy}
      disabled={busy}
      tooltip={hint}
      onClick={toggle}
      className={cn(
        STATUS_BAR_TEXT_BUTTON_CLASS,
        'min-w-7 text-text-secondary aria-pressed:bg-muted aria-pressed:text-text-primary'
      )}
    >
      <span className="relative inline-flex" aria-hidden="true">
        <Icon className={cn(busy && 'animate-spin', error && 'text-destructive')} />
        {enabled && !busy && !error && (
          <Check className="absolute -bottom-0.5 -right-1 !size-2.5 rounded-full bg-muted !stroke-[3]" />
        )}
      </span>
      <span className="max-lg:sr-only">{label}</span>
      {error && (
        <span className="sr-only" role="alert">
          {hint}
        </span>
      )}
    </Button>
  )
}
