import { CompositedSpinner } from '@/components/common/CompositedSpinner'
import {
  resumeComputerUse,
  stopComputerUseCurrentAction,
  takeOverComputerUse,
} from '@/desktop/computerUse'
import { useTranslation } from '@/hooks/useTranslation'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Loader2, Pause, Play, Square } from 'lucide-react'
import { useRef, useState, useSyncExternalStore } from 'react'
import { ComputerUseAppPrompt } from './ComputerUseAppPrompt'
import { computerUseStatusStore as store } from './computerUseStatusStore'

export function ComputerUseActivityIndicator() {
  const { t } = useTranslation('common')
  const status = useSyncExternalStore(
    isElectronRuntime() ? store.subscribe : subscribeIdleResource,
    store.getSnapshot,
    store.getSnapshot
  )
  const pending = useRef<typeof status>(null)
  const [submitting, setSubmitting] = useState<typeof status>(null)
  const busy = submitting === status
  const [failed, setFailed] = useState<typeof status>(null)
  const paused = status?.paused
  const stopping = Boolean(paused && status.currentTool)

  const act = async (takeOver = false) => {
    if (!status || pending.current === status || stopping || status !== store.getSnapshot()) return
    pending.current = status
    setSubmitting(status)
    setFailed(null)
    try {
      await store.updateFrom(
        paused ? resumeComputerUse : takeOver ? takeOverComputerUse : stopComputerUseCurrentAction
      )
    } catch (error) {
      console.error('[Wework] Failed to change computer use activity:', error)
      setFailed(status)
    } finally {
      if (pending.current === status) {
        pending.current = null
        setSubmitting(null)
      }
    }
  }

  useWindowEvent(
    'keydown',
    event => {
      if (event.key !== 'Escape' || event.repeat || paused) return
      event.preventDefault()
      void act()
    },
    { enabled: Boolean(status?.currentTool && !paused && !status.pendingApp) }
  )

  if (!status?.currentTool && !paused) return null
  if (status.pendingApp) {
    return getDesktopWindowLabel() === 'main' ? (
      <ComputerUseAppPrompt key={status.pendingApp.requestId} request={status.pendingApp} />
    ) : null
  }
  const label = stopping
    ? t('workbench.computer_use_stopping')
    : paused
      ? t('workbench.computer_use_state_paused')
      : t('workbench.computer_use_current_action', { action: status.currentTool })

  return (
    <div
      data-embedded-browser-occlusion
      data-testid="computer-use-activity-indicator"
      className="fixed left-1/2 top-12 z-system-popover flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-2xl border border-border bg-popover/95 px-4 py-2.5 text-sm text-text-primary shadow-xl backdrop-blur-md"
    >
      {paused && !stopping ? (
        <Pause aria-hidden className="h-4 w-4 shrink-0" />
      ) : (
        <CompositedSpinner icon={Loader2} className="h-4 w-4 shrink-0 text-primary" />
      )}
      <div className="min-w-0">
        <div
          role={paused ? 'status' : undefined}
          title={label}
          className={paused ? '' : 'truncate'}
        >
          {label}
        </div>
        {failed === status && (
          <div role="alert" className="text-xs text-destructive">
            {paused
              ? t('workbench.computer_use_resume_failed')
              : t('workbench.computer_use_stop_failed')}
          </div>
        )}
      </div>
      {!paused && (
        <ControlButton
          type="button"
          variant="outline"
          size="sm"
          data-testid="computer-use-take-over-button"
          disabled={busy}
          onClick={() => void act(true)}
          className="h-7 shrink-0 text-xs"
        >
          {t('workbench.computer_use_panel_take_over')}
        </ControlButton>
      )}
      <ControlButton
        key={paused ? 'resume' : 'stop'}
        variant="primary"
        size="sm"
        type="button"
        data-testid={paused ? 'computer-use-resume-button' : 'computer-use-stop-button'}
        disabled={busy || stopping}
        aria-busy={busy}
        onClick={() => void act()}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-text-primary px-2.5 text-xs font-medium text-background hover:opacity-85 disabled:opacity-50"
      >
        {paused ? <Play aria-hidden /> : <Square aria-hidden className="h-3 w-3 fill-current" />}
        {paused ? t('workbench.computer_use_resume') : t('workbench.computer_use_stop')}
      </ControlButton>
      {!paused && (
        <span className="hidden shrink-0 text-xs text-text-muted sm:inline">
          {t('workbench.computer_use_stop_hint')}
        </span>
      )}
    </div>
  )
}
