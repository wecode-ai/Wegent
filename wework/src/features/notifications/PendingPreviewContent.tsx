import { useProjectSubmitting } from './projectSubmissions'
import { useState, type ReactNode } from 'react'
import { PendingProjectWork } from './PendingProjectWork'
import { MoveToHandledButton } from './InteractionActionSummary'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { PendingAnswer } from './PendingAnswer'
import { InteractionActions, InteractionPrompt, PendingMessage } from './InteractionContent'
import { Maximize2, MessageCircle } from 'lucide-react'
import { canDiscussQuestion, useQuestionDiscussion } from './questionDiscussion'
import {
  canRetryOwnerReply,
  canQuickReply,
  interactionReplyTarget,
  type RuntimeInteraction,
} from './runtimeInteractions'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import { pendingDismissal, type PendingWorkRow } from './pendingWorkRows'

export function PendingPreviewContent({
  actions,
  project,
  onNext,
  onDismiss,
  disabled,
  label,
  title,
  question,
  request,
  onOpen,
  inQueue = false,
}: {
  actions?: ReactNode
  project?: PendingWorkRow
  onNext?: () => void
  onDismiss?: () => void
  disabled?: boolean
  label: string
  title: string
  question: string
  request?: RuntimeInteraction
  onOpen: () => void
  inQueue?: boolean
}) {
  const { t } = useTranslation('common')
  const submitting = useProjectSubmitting(useRuntimeInteractions()?.projectSubmissions, project?.id)
  const projectAction = project?.projectAction

  const target = request && interactionReplyTarget(request)
  const destination = target || (request && canRetryOwnerReply(request) ? 'owner' : null)
  const compose = destination || (request?.replyLookupFailed && canQuickReply(request.payload))
  const heading = projectAction
    ? title
    : title && title !== question
      ? label + ' · ' + title
      : label
  return (
    <div
      data-pending-editor
      className={
        inQueue
          ? 'flex min-w-0 flex-col gap-3 [--pending-body:max(6rem,calc(min(82dvh,var(--available-height,100dvh))_-_18rem))]'
          : 'flex min-w-0 flex-col gap-2'
      }
    >
      <p title={heading} className="truncate pr-8 text-xs font-normal text-text-secondary">
        {heading}
      </p>

      {projectAction ? (
        <h2
          data-testid={inQueue ? 'interaction-question' : 'pending-preview-question'}
          title={question}
          className="line-clamp-2 text-base font-medium leading-5 [overflow-wrap:anywhere]"
        >
          {question}
        </h2>
      ) : (
        <PendingMessage
          content={question}
          testId={inQueue ? 'interaction-question' : 'pending-preview-question'}
        />
      )}
      {project?.project && projectAction && (
        <PendingProjectWork project={project.project} action={projectAction} onOpen={onOpen} />
      )}
      {request && (
        <div className="flex items-center justify-between gap-2">
          <InteractionPrompt item={request} target={destination} />
          {compose && !request.replyLookupFailed && actions}
        </div>
      )}
      {request &&
        (compose ? (
          <PendingAnswer key={request.id} item={request} />
        ) : (
          <PreviewRequestActions key={request.id} request={request}>
            {actions}
          </PreviewRequestActions>
        ))}
      <InteractionActions>
        <Button
          variant="ghost"
          size="sm"
          data-testid={inQueue ? 'interaction-show-context' : 'pending-preview-open'}
          onClick={onOpen}
          className="gap-1.5 px-2 text-xs font-normal text-text-secondary"
        >
          <Maximize2 aria-hidden="true" /> {t('interactions.view_context')}
        </Button>
        {request?.replyLookupFailed && actions}
        {!inQueue && (project || request) && (
          <PreviewDismiss submitting={submitting} project={project} request={request} />
        )}
        {onNext && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ml-auto px-2 text-xs font-normal text-text-secondary"
            data-testid="interaction-next"
            disabled={disabled || submitting}
            onClick={onNext}
          >
            {t('interactions.next_item')}
          </Button>
        )}
        {onDismiss && (
          <MoveToHandledButton
            compact
            disabled={submitting || Boolean(disabled)}
            onClick={onDismiss}
          />
        )}
      </InteractionActions>
    </div>
  )
}

function PreviewRequestActions({
  request,
  children,
}: {
  request: RuntimeInteraction
  children?: ReactNode
}) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const discussion = useQuestionDiscussion()
  if (!interactions) return null
  const busy = interactions.busy.has(request.id)
  const canDiscuss =
    !children && !request.cached && discussion && canDiscussQuestion(request.payload)
  return (
    <div className="flex flex-wrap items-center gap-1">
      {children ??
        (canDiscuss && (
          <Button
            variant="secondary"
            size="sm"
            data-testid="pending-preview-discuss"
            disabled={busy}
            onClick={() => discussion.open(request.task.address, request.payload)}
          >
            <MessageCircle aria-hidden="true" />
            {t('question_discussion.open')}
          </Button>
        ))}
    </div>
  )
}

function PreviewDismiss({
  submitting,
  project,
  request,
}: {
  submitting: boolean
  project?: PendingWorkRow
  request?: RuntimeInteraction
}) {
  const interactions = useRuntimeInteractions()
  const { t } = useTranslation('common')
  const [failed, setFailed] = useState(false)
  const item = request ?? (project && pendingDismissal(project))
  if (!interactions || !item) return null
  return (
    <>
      <MoveToHandledButton
        compact
        disabled={submitting || interactions.busy.has(item.id)}
        onClick={() => {
          setFailed(false)
          void interactions.dismiss(item).catch(() => setFailed(true))
        }}
      />
      {failed && (
        <span role="alert" className="text-sm text-status-error">
          {t('interactions.dismiss_failed')}
        </span>
      )}
    </>
  )
}
