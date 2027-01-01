import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  Menu,
  MenuContent,
  MenuTrigger,
  MenuCheckboxItem,
  MenuItemIndicator,
} from '@wegent/collaboration/controls/MenuParts'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Check, CircleAlert, Coffee, LoaderCircle } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { useTranslation } from '@/hooks/useTranslation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { cn } from '@/lib/utils'
import { STATUS_BAR_TEXT_BUTTON_CLASS } from './paneHeaderStyles'

import { isAwayMode, type AwayMode } from '../../../electron/src/shared/away-mode'

const awayMode = createAsyncResource(
  'desktop/away-mode',
  signal => invokeDesktopHost<AwayMode>('awayMode.get', {}, signal),
  { refreshOnSubscribe: true }
)

function subscribe(listener: () => void) {
  const disconnect = subscribeDesktopHostEvents(({ type, payload }) => {
    if (type !== 'awayMode.changed') return
    if (isAwayMode(payload)) awayMode.update(() => payload)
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
  const { data: settings, status } = useSyncExternalStore(subscribe, awayMode.getSnapshot)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const busy = saving || status === 'loading' || status === 'idle'
  const error = failed || status === 'error'
  const label = t('workbench.away_mode')
  const enabled = settings?.preventSleep || settings?.pauseQuestions
  const options = [
    ['preventSleep', t('workbench.away_mode_sleep')],
    ['pauseQuestions', t('workbench.away_mode_questions')],
  ] as const
  const hint = error
    ? t('workbench.away_mode_error')
    : [label, ...options.filter(([key]) => settings?.[key]).map(([, name]) => name)].join(' · ')
  const toggle = async (option: keyof AwayMode, checked: boolean) => {
    setFailed(false)
    setSaving(true)
    try {
      const before = awayMode.getSnapshot()
      const applied = await invokeDesktopHost<AwayMode>('awayMode.set', {
        option,
        enabled: checked,
      })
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
    <Menu
      onOpenChange={open => {
        if (open && status === 'error') void awayMode.reload()
      }}
    >
      <MenuTrigger
        render={<Button type="button" variant="unstyled" tooltip={hint} />}
        data-testid="workbench-away-mode"
        aria-label={label}
        aria-busy={busy}
        className={cn(
          STATUS_BAR_TEXT_BUTTON_CLASS,
          'min-w-7 text-text-secondary',
          enabled && 'bg-muted text-text-primary'
        )}
      >
        <span className="relative inline-flex" aria-hidden="true">
          <Icon className={cn(busy && 'animate-spin', error && 'text-destructive')} />
          {enabled && !busy && !error && (
            <Check className="absolute -bottom-0.5 -right-1 !size-2.5 rounded-full bg-muted !stroke-[3]" />
          )}
        </span>
        <span className="max-lg:sr-only">{label}</span>
      </MenuTrigger>
      <MenuContent
        side="top"
        align="end"
        aria-label={label}
        className="min-w-48"
        data-embedded-browser-occlusion
      >
        {options.map(([key, name]) => (
          <MenuCheckboxItem
            key={key}
            value={key}
            data-testid={'workbench-away-mode-' + key}
            checked={settings?.[key] ?? false}
            disabled={busy || !settings}
            closeOnSelect={false}
            onCheckedChange={checked => void toggle(key, checked)}
          >
            <span className="flex-1">{name}</span>
            <MenuItemIndicator>
              <Check className="size-4" />
            </MenuItemIndicator>
          </MenuCheckboxItem>
        ))}
        {error && (
          <div className="px-2 py-1 text-xs text-destructive" role="alert">
            {hint}
          </div>
        )}
      </MenuContent>
    </Menu>
  )
}
