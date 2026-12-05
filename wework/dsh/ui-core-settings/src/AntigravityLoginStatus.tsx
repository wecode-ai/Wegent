import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@wegent/collaboration/markdown/Button'
import type {
  AntigravityLoginSnapshot,
  createAntigravityAccountSession,
} from './antigravityAccountSession'

export function AntigravityLoginStatus({
  session,
  status: { phase, error, verification },
}: {
  status: AntigravityLoginSnapshot
  session: ReturnType<typeof createAntigravityAccountSession>
}) {
  const { t } = useTranslation('common')
  const busy = phase !== 'idle'

  if (!busy && !error && !verification) return null

  const message = busy
    ? t(
        {
          checking_account: 'workbench.antigravity_verification_checking',
          starting: 'workbench.antigravity_login_starting',
          waiting: 'workbench.antigravity_login_waiting',
          awaiting_code: 'workbench.antigravity_login_awaiting_code',
          verifying: 'workbench.antigravity_login_verifying',
          cancelling: 'workbench.antigravity_login_cancelling',
        }[phase]
      )
    : verification
      ? t(
          verification === 'opened'
            ? 'workbench.antigravity_verification_opened'
            : 'workbench.antigravity_verification_not_requested'
        )
      : null
  return (
    <section className="space-y-2" aria-label={t('workbench.antigravity_login')}>
      {message ? (
        <p role="status" className="text-sm text-text-secondary">
          {message}
        </p>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="text-sm text-text-secondary"
          data-testid="antigravity-login-error"
        >
          {t(
            {
              open: 'workbench.antigravity_login_open_failed',
              login: 'workbench.antigravity_login_failed',
              submit: 'workbench.antigravity_login_submit_failed',
              cancel: 'workbench.antigravity_login_cancel_failed',
              timeout: 'workbench.antigravity_login_timed_out',
              busy: 'workbench.antigravity_login_busy',
              probe: 'workbench.antigravity_login_probe_failed',
              verification: 'workbench.antigravity_verification_failed',
              verification_open: 'workbench.antigravity_verification_open_failed',
              configuration: 'workbench.antigravity_login_configuration_changed',
            }[error]
          )}
        </p>
      ) : null}
      {phase === 'awaiting_code' ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={event => {
            event.preventDefault()
            const form = event.currentTarget
            const code = new FormData(form).get('code')
            form.reset()
            if (typeof code === 'string') void session.submit(code)
          }}
        >
          <label className="grid min-w-0 flex-1 gap-1 text-sm">
            {t('workbench.antigravity_login_code')}
            <input
              data-testid="antigravity-login-code"
              name="code"
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              required
            />
          </label>
          <Button type="submit" size="sm" data-testid="antigravity-login-submit">
            {t('workbench.antigravity_login_submit')}
          </Button>
        </form>
      ) : null}
      {busy ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="antigravity-login-cancel"
          disabled={phase === 'cancelling'}
          onClick={() => void session.cancel()}
        >
          {t(
            phase === 'checking_account'
              ? 'workbench.conversation_provider_cancel'
              : 'workbench.antigravity_login_cancel'
          )}
        </Button>
      ) : null}
    </section>
  )
}
