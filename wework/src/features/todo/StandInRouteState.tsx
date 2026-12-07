import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { CircleAlert } from 'lucide-react'
import type { ReactNode } from 'react'

export function StandInRouteLoading() {
  const { t } = useTranslation('common')
  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center p-5 text-sm text-text-secondary"
      role="status"
      data-testid="stand-in-route-loading"
    >
      {t('standIn.loading')}
    </div>
  )
}

export function StandInRouteFailure({
  title,
  description,
  onRetry,
  onReturn,
  retryTestId = 'stand-in-route-retry',
  retryDisabled,
  actions,
  inline = false,
}: {
  title: string
  description: string
  onRetry?(): void
  onReturn?(): void
  retryTestId?: string
  retryDisabled?: boolean
  actions?: ReactNode
  inline?: boolean
}) {
  const { t } = useTranslation('collaborationExp')
  return (
    <section
      className={
        inline
          ? 'flex min-w-0 justify-center border-b border-border px-5 py-3'
          : 'flex min-h-0 min-w-0 flex-1 items-center justify-center px-5 py-8'
      }
      role="alert"
      data-testid="stand-in-route-error"
    >
      <div className="flex w-full max-w-xl items-start gap-3">
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-text-secondary" />
        <div className="min-w-0 space-y-2">
          <h2 className="heading-sm font-medium">{title}</h2>
          <p className="break-words text-sm text-text-secondary">{description}</p>
          <div className="flex flex-wrap gap-2">
            {onReturn && (
              <Button
                className="min-h-11 md:min-h-8"
                data-testid="stand-in-route-return"
                onClick={onReturn}
              >
                {t('assistant.entry.back')}
              </Button>
            )}
            {onRetry && (
              <Button
                variant={onReturn ? 'outline' : undefined}
                className="min-h-11 md:min-h-8"
                data-testid={retryTestId}
                disabled={retryDisabled}
                onClick={onRetry}
              >
                {t('assistant.retry')}
              </Button>
            )}
            {actions}
          </div>
        </div>
      </div>
    </section>
  )
}
