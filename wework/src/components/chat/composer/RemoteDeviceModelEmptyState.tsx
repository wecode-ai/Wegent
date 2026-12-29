import { Loader2, RefreshCw } from 'lucide-react'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceModelCatalogError } from '@/types/api'

export function RemoteDeviceModelEmptyState({
  loading,
  error,
  onRetry,
  compact = false,
}: {
  loading: boolean
  error: DeviceModelCatalogError | null
  onRetry?: () => void
  compact?: boolean
}) {
  const { t } = useTranslation('common')
  const errorMessage = error?.code
    ? t(`workbench.runner_catalog_${error.code}`, {
        defaultValue: t('workbench.runner_catalog_error'),
      })
    : error
      ? t('workbench.runner_catalog_error')
      : null

  if (compact) {
    if (!errorMessage) return null
    return (
      <div
        data-testid="remote-model-catalog-notice"
        data-error-code={error?.code ?? undefined}
        className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2"
      >
        <p className="min-w-0 text-xs leading-4 text-text-secondary" role="alert">
          {errorMessage}
        </p>
        {onRetry ? (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="remote-model-catalog-retry"
            onClick={onRetry}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-text-primary hover:bg-muted"
          >
            <RefreshCw className="h-3 w-3 shrink-0 text-text-secondary" aria-hidden="true" />
            {t('workbench.runner_catalog_retry')}
          </ControlButton>
        ) : null}
      </div>
    )
  }

  return (
    <div
      data-testid="remote-model-catalog-empty-state"
      data-error-code={error?.code ?? undefined}
      className="space-y-2.5 px-3 py-4"
    >
      <div className="space-y-1">
        <p className="flex items-center gap-2 text-sm font-medium text-text-primary">
          {loading ? (
            <>
              <span
                className="inline-flex h-4 w-4 shrink-0 animate-spin will-change-transform"
                aria-hidden="true"
              >
                <Loader2 className="h-4 w-4 text-text-secondary" aria-hidden="true" />
              </span>
              {t('workbench.local_model_loading_models_action')}
            </>
          ) : (
            t('workbench.no_models')
          )}
        </p>
        {!loading && errorMessage ? (
          <p className="text-xs leading-5 text-text-secondary" role="alert">
            {errorMessage}
          </p>
        ) : null}
      </div>
      {!loading && onRetry ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="remote-model-catalog-retry"
          onClick={onRetry}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-sm font-medium text-text-primary hover:bg-muted"
        >
          <RefreshCw className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
          {t('workbench.runner_catalog_retry')}
        </ControlButton>
      ) : null}
    </div>
  )
}
