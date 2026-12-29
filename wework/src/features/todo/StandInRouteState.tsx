import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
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

export function StandInRouteState({
  testId,
  title,
  description,
  onRetry,
  onReturn,
  retryTestId = 'stand-in-route-retry',
  retryDisabled,
  actions,
  inline = false,
  role = 'alert',
  children,
}: {
  testId?: string
  title: string
  description?: string | null
  onRetry?(): void
  onReturn?(): void
  retryTestId?: string
  retryDisabled?: boolean
  actions?: ReactNode
  inline?: boolean
  role?: 'status' | 'alert'
  children?: ReactNode
}) {
  const { t } = useTranslation('common')
  return (
    <div
      data-testid={testId}
      className={
        inline
          ? 'border-b border-border px-5 py-3'
          : 'flex min-h-0 flex-1 overflow-y-auto px-5 py-8'
      }
    >
      <div className={inline ? 'min-w-0' : 'm-auto w-full min-w-0 max-w-xl'}>
        <section
          className={inline ? 'flex flex-wrap items-center justify-between gap-3' : 'space-y-4'}
          role={role}
          data-testid={role === 'alert' ? 'stand-in-route-error' : undefined}
        >
          <div className="min-w-0 space-y-1 break-words">
            <h2 className={inline ? 'text-sm font-medium' : 'text-heading-md font-semibold'}>
              {title}
            </h2>
            {description && (
              <p className="text-sm leading-relaxed text-text-secondary">{description}</p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onReturn && (
              <Button size="sm" data-testid="stand-in-route-return" onClick={onReturn}>
                {t('standIn.entry.back')}
              </Button>
            )}
            {onRetry && (
              <Button
                size="sm"
                variant={onReturn ? 'outline' : undefined}
                data-testid={retryTestId}
                disabled={retryDisabled}
                onClick={onRetry}
              >
                {t('standIn.retry')}
              </Button>
            )}
            {actions}
          </div>
        </section>
        {children}
      </div>
    </div>
  )
}
