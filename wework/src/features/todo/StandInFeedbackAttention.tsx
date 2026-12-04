import { useTranslation } from '@/hooks/useTranslation'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import type { feedbackAttentionForRole } from './standInProcessingFailure'

export function StandInFeedbackAttention({
  counts,
  onReview,
  onRetry,
  retrying,
  disabled,
}: {
  counts: ReturnType<typeof feedbackAttentionForRole>
  onReview(): void
  onRetry(): void
  retrying?: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation('common')
  if (!counts.total && !counts.unavailable) return null
  return (
    <div
      className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/60 px-3 py-2 text-sm"
      data-testid="stand-in-feedback-attention"
    >
      <div className="min-w-0 flex-1 space-y-1">
        {counts.total > 0 && (
          <div className="space-y-1" role="status">
            {counts.ambiguous > 0 && (
              <p>{t('standIn.processing.feedback_ambiguous', { count: counts.ambiguous })}</p>
            )}
            {counts.inquiries > 0 && (
              <p>
                {t('standIn.processing.feedback_deleted_inquiries', { count: counts.inquiries })}
              </p>
            )}
            {counts.issues > 0 && (
              <p>{t('standIn.processing.feedback_deleted_issues', { count: counts.issues })}</p>
            )}
            {counts.gaps > 0 && (
              <p>{t('standIn.processing.feedback_comment_gaps', { count: counts.gaps })}</p>
            )}
          </div>
        )}
        {counts.unavailable && (
          <div role="alert" className="space-y-1 text-text-secondary">
            {counts.ownerUnavailable ? (
              <p>{t('standIn.processing.feedback_owner_unavailable')}</p>
            ) : (
              <>
                {counts.issueUnavailable && (
                  <p>{t('standIn.processing.feedback_issue_unavailable')}</p>
                )}
                {counts.dingTalkUnavailable && (
                  <p>{t('standIn.processing.feedback_dingtalk_unavailable')}</p>
                )}
              </>
            )}
          </div>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {counts.unavailable && (
          <ControlButton
            variant="outline"
            size="sm"
            type="button"
            data-testid="stand-in-feedback-retry"
            disabled={retrying}
            className="min-h-11 rounded-md border border-border bg-background px-3 hover:bg-muted md:min-h-8"
            onClick={onRetry}
          >
            {t('standIn.reload')}
          </ControlButton>
        )}
        {counts.total > 0 && (
          <ControlButton
            variant="outline"
            size="sm"
            type="button"
            data-testid="stand-in-feedback-review"
            disabled={disabled}
            className="min-h-11 rounded-md border border-border bg-background px-3 hover:bg-muted md:min-h-8"
            onClick={onReview}
          >
            {t('standIn.processing.feedback_review')}
          </ControlButton>
        )}
      </div>
    </div>
  )
}
