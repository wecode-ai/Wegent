import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { FeedbackDestination, FeedbackResult } from './feedbackApi'

export function FeedbackChannelStatus({
  destination,
  outcome,
  recheck,
  disabled,
}: {
  destination: FeedbackDestination | null
  outcome: FeedbackResult | null
  recheck: () => void
  disabled: boolean
}) {
  const { t } = useTranslation('common')
  if (!destination)
    return (
      <p className="mt-3 text-xs text-text-secondary" role="status">
        {t('workbench.feedback_checking')}
      </p>
    )
  if (destination.state !== 'configured') {
    const reason = destination.state === 'failed' ? destination.reason : 'unconfigured'
    return (
      <div className="mt-3 flex items-center gap-2 text-xs">
        <span data-testid="task-feedback-channel-unavailable" data-reason={reason} role="status">
          {t(`workbench.feedback_error_${reason}`)} {t('workbench.feedback_export_available')}
        </span>
        <Button
          variant="unstyled"
          type="button"
          className="min-h-11 shrink-0 px-2 text-text-secondary hover:bg-muted md:min-h-8"
          data-testid="task-feedback-recheck"
          disabled={disabled}
          onClick={recheck}
        >
          {t('workbench.feedback_recheck')}
        </Button>
      </div>
    )
  }
  return (
    <div className="mt-3 text-xs text-text-secondary" role="status">
      <p data-testid="task-feedback-destination" className="break-all">
        {t('workbench.feedback_destination', {
          host: destination.host,
          project: destination.project_id,
        })}
      </p>
      {!destination.accepts_bundle && <p>{t('workbench.feedback_submit_native_text_notice')}</p>}
      {outcome?.state === 'partial' && (
        <p className="mt-1 text-text-primary">
          {t(`workbench.feedback_partial_${outcome.attachment_error}`, { item: outcome.item_id })}
        </p>
      )}
      {outcome?.state === 'unknown' && (
        <p className="mt-1 text-text-primary">
          {t('workbench.feedback_unknown', { reportId: outcome.report_id })}
        </p>
      )}
    </div>
  )
}
