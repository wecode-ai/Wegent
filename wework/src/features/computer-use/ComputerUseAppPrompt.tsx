import { Button } from '@/components/ui/button'
import { resolveComputerUseApp, type ComputerUseStatus } from '@/desktop/computerUse'
import { useTranslation } from '@/hooks/useTranslation'
import { useEscapeKey } from '@wegent/collaboration/dom-events'
import { Loader2, ShieldAlert } from 'lucide-react'
import { useRef, useState } from 'react'
import { computerUseStatusStore as store } from './computerUseStatusStore'

type AppRequest = NonNullable<ComputerUseStatus['pendingApp']>
type Decision = Parameters<typeof resolveComputerUseApp>[1]

/** Like browser approvals, leave focus in the user's current app or editor. */
export function ComputerUseAppPrompt({ request }: { request: AppRequest }) {
  const { t } = useTranslation('common')
  const panel = useRef<HTMLElement>(null)
  const sending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const decide = async (decision: Decision) => {
    if (sending.current || request.requestId !== store.getSnapshot()?.pendingApp?.requestId) return
    sending.current = true
    setBusy(true)
    setFailed(false)
    try {
      // The host event closes this request, even if the next one arrives before the reply.
      await resolveComputerUseApp(request.requestId, decision)
    } catch (error) {
      console.error('[Wework] Failed to resolve computer use app request:', error)
      sending.current = false
      setBusy(false)
      setFailed(true)
    }
  }
  useEscapeKey(() => void decide('deny'), !busy, panel)

  return (
    <aside
      ref={panel}
      data-embedded-browser-occlusion
      data-testid="computer-use-app-prompt"
      aria-labelledby="computer-use-app-title"
      aria-busy={busy}
      className="fixed left-1/2 top-12 z-popover flex max-h-[calc(100dvh-4rem)] w-[520px] max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col gap-3 overflow-y-auto rounded-2xl border border-border bg-popover p-4 text-sm text-text-primary shadow-lg"
    >
      <div className="flex items-start gap-2" role="status">
        <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h2 id="computer-use-app-title" className="text-base font-medium">
            {request.risk
              ? t('workbench.computer_use_risk_' + request.risk, { app: request.name })
              : request.canRemember
                ? t('workbench.computer_use_app_prompt_title', { app: request.name })
                : t('workbench.computer_use_app_prompt_global')}
          </h2>
          {request.executable && (
            <p
              dir="ltr"
              className="mt-1 select-text whitespace-pre-wrap text-xs text-text-secondary"
            >
              {request.executable} {request.identifier && <code>· {request.identifier}</code>}
            </p>
          )}
          <p className="mt-2">
            {t('workbench.computer_use_app_prompt_actions.' + request.tool, {
              defaultValue: t('workbench.computer_use_app_prompt_tool'),
            })}{' '}
            <code className="text-xs text-text-secondary">{request.tool}</code>
          </p>
          {request.step && (
            <p className="mt-1 text-sm font-medium">
              {t('workbench.computer_use_risk_step', {
                index: request.step.index,
                total: request.step.total,
                tool: request.step.tool,
                windowId: request.step.windowId,
              })}
            </p>
          )}
          <p className="mt-1 text-text-secondary">
            {request.risk
              ? t(
                  request.tool === 'run_steps'
                    ? 'workbench.computer_use_risk_batch'
                    : 'workbench.computer_use_risk_once'
                )
              : request.canRemember
                ? t(
                    request.canAllowSession
                      ? 'workbench.computer_use_app_prompt_session_scope'
                      : 'workbench.computer_use_app_prompt_scope'
                  )
                : t('workbench.computer_use_app_prompt_global_scope')}
          </p>
          {!request.risk && (
            <p className="mt-1 text-xs text-text-secondary">
              {t('workbench.computer_use_app_prompt_writes')}
            </p>
          )}
        </div>
      </div>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t('workbench.computer_use_app_prompt_failed')}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {busy && <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="computer-use-app-deny"
          disabled={busy}
          onClick={() => void decide('deny')}
        >
          {t('common.cancel')}
        </Button>
        {request.canRemember && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="computer-use-app-always"
            disabled={busy}
            onClick={() => void decide('always')}
          >
            {t('workbench.computer_use_app_prompt_always')}
          </Button>
        )}
        {request.canAllowSession && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="computer-use-app-session"
            disabled={busy}
            onClick={() => void decide('session')}
          >
            {t('workbench.computer_use_app_prompt_session')}
          </Button>
        )}
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-testid="computer-use-app-once"
          disabled={busy}
          onClick={() => void decide('once')}
        >
          {t('workbench.computer_use_app_prompt_once')}
        </Button>
      </div>
    </aside>
  )
}
