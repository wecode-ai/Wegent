import { useProjectSubmitting } from './projectSubmissions'
import { useRef, useState } from 'react'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { PendingProjectWork } from './PendingProjectWork'
import { MoveToHandledButton, OpenInteractionSource } from './InteractionActionSummary'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { PendingAnswer } from './PendingAnswer'
import { InteractionTime } from './InteractionTime'
import {
  InteractionActions,
  InteractionPrompt,
  InteractionQuestion,
  PendingMessage,
} from './InteractionContent'
import { Maximize2, MessageCircle } from 'lucide-react'
import { canDiscussQuestion, useQuestionDiscussion } from './questionDiscussion'
import {
  isInteractionApproval,
  canRetryOwnerReply,
  canReplyWithText,
  interactionReplyTarget,
  type RuntimeInteraction,
  hasMultipleQuestions,
} from './runtimeInteractions'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import { nextPendingRow, pendingDismissal, type PendingWorkRow } from './pendingWorkRows'

export const pendingCardClass =
  'flex w-[420px] max-w-[var(--available-width)] max-h-[min(82dvh,var(--available-height))] flex-col overflow-hidden rounded-xl border border-border bg-popover p-0 text-sm text-text-primary shadow-lg'

export function PendingPreviewContent({
  focusOnMount = false,
  onSelect,
  project,
  onPin,
  onDismiss,
  disabled,
  label,
  title,
  question: prompt,
  request,
  onOpen,
  inQueue = false,
}: {
  focusOnMount?: boolean
  onSelect: (row: PendingWorkRow) => void
  project?: PendingWorkRow
  onPin?: () => void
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
  const headingRef = useRef<HTMLParagraphElement>(null)
  useFocusRequest(headingRef, undefined, { enabled: focusOnMount })
  const interactions = useRuntimeInteractions()
  const submitting = useProjectSubmitting(interactions?.projectSubmissions, project?.id)
  const id = request?.id ?? project?.id
  const busy = submitting || disabled || Boolean(id && interactions?.busy.has(id))
  const count = (interactions?.pending.length ?? 0) + (interactions?.projectIssues?.count ?? 0)
  const [failed, setFailed] = useState(false)
  const approval = isInteractionApproval(request?.payload)
  const actions = !approval && request && <PreviewDiscuss request={request} inQueue={inQueue} />
  const dismiss = () => {
    if (onDismiss) return onDismiss()
    const item = request ?? (project && pendingDismissal(project))
    if (!interactions || !item) return
    setFailed(false)
    void interactions.dismiss(item).catch(() => setFailed(true))
  }
  const projectAction = project?.projectAction

  const target = request && interactionReplyTarget(request)
  const destination = target || (request && canRetryOwnerReply(request) ? 'owner' : null)
  const compose = destination || (request?.replyLookupFailed && canReplyWithText(request.payload))
  const form = destination && hasMultipleQuestions(request)
  const question = prompt || title
  const heading = projectAction
    ? title
    : title && title !== question
      ? label + ' · ' + title
      : label
  return (
    <div
      data-pending-editor
      data-testid={approval ? 'interaction-action-summary' : undefined}
      onPointerDownCapture={onPin}
      onKeyDownCapture={onPin}
      className="flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto [&>*]:shrink-0 overscroll-contain p-4 pb-2 [--pending-body:max(6rem,calc(min(82dvh,var(--available-height,100dvh))_-_18rem))]"
    >
      <p
        ref={headingRef}
        tabIndex={-1}
        title={heading}
        className="truncate pr-8 text-xs font-normal text-text-secondary"
      >
        {heading}
      </p>

      {approval && request ? (
        <>
          <InteractionPrompt item={request} target={null} approval>
            <InteractionTime timestamp={request.createdAt} testId="interaction-detail-time" />
          </InteractionPrompt>
          <InteractionQuestion>{question}</InteractionQuestion>
        </>
      ) : projectAction ? (
        <h2
          data-testid={inQueue ? 'interaction-question' : 'pending-preview-question'}
          title={question}
          className="line-clamp-2 text-base font-medium leading-5 [overflow-wrap:anywhere]"
        >
          {question}
        </h2>
      ) : form ? null : (
        <PendingMessage
          content={question}
          testId={inQueue ? 'interaction-question' : 'pending-preview-question'}
        />
      )}
      {project?.project && projectAction && (
        <PendingProjectWork project={project.project} action={projectAction} onOpen={onOpen} />
      )}
      {!approval && request && (
        <div className="flex items-center justify-between gap-2">
          <InteractionPrompt item={request} target={destination} />
          {!request.replyLookupFailed && actions}
        </div>
      )}
      {!approval && request && compose && <PendingAnswer key={request.id} item={request} />}
      {failed && (
        <span role="alert" className="text-sm text-status-error">
          {t('interactions.dismiss_failed')}
        </span>
      )}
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
        {approval && request && <OpenInteractionSource item={request} secondary />}
        {request?.replyLookupFailed && actions}
        {count > 1 && interactions && id && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ml-auto px-2 text-xs font-normal text-text-secondary"
            data-testid="interaction-next"
            disabled={busy}
            onClick={() => {
              const next = nextPendingRow(interactions, id)
              if (next) onSelect(next)
            }}
          >
            {t('interactions.next_item')}
          </Button>
        )}
        <MoveToHandledButton compact disabled={busy} onClick={dismiss} />
      </InteractionActions>
    </div>
  )
}

function PreviewDiscuss({ request, inQueue }: { request: RuntimeInteraction; inQueue: boolean }) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const discussion = useQuestionDiscussion()
  if (!discussion || request.cached || !canDiscussQuestion(request.payload)) return null
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid={inQueue ? 'interaction-discuss' : 'pending-preview-discuss'}
      disabled={interactions?.busy.has(request.id)}
      onClick={() => discussion.open(request.task.address, request.payload)}
      className="gap-1.5 px-2 font-normal text-text-secondary"
    >
      <MessageCircle aria-hidden="true" />
      {t('question_discussion.open')}
    </Button>
  )
}
