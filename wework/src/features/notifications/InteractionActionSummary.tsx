import type { ReactNode, Ref } from 'react'
import { ArrowUpRight, Bot, CircleCheck, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { InteractionTime } from './InteractionTime'
import { RuntimeInteractionReply } from './RuntimeInteractionReply'
import { interactionReplyTarget, type RuntimeInteraction } from './runtimeInteractions'
import { openWeworkScheme } from './schemeEvents'
import { weworkTaskScheme } from './scheme'

function actionPrompt(
  item: RuntimeInteraction,
  approval: boolean,
  target: ReturnType<typeof interactionReplyTarget>
) {
  if (item.cached) return 'cached'
  if (approval) return 'review_approval'
  if (item.sharedRequest?.status === 'answering') return 'answer_pending'
  if (!target) return 'needs_action'
  if (target === 'owner') return 'reply_privately'
  return target === 'thread' || target === 'shared' ? 'reply_in_issue' : 'reply_to_assistant'
}

/** Keep the requested action visible above its supporting conversation or Issue. */
export function InteractionActionSummary({
  item,
  discuss,
  approval,
  originalUrl,
  headingRef,
  disabled,
  dismissFailed,
  onDismiss,
}: {
  item: RuntimeInteraction
  discuss: ReactNode
  approval: boolean
  originalUrl: string
  headingRef: Ref<HTMLHeadingElement>
  disabled: boolean
  dismissFailed: boolean
  onDismiss: (id: string) => void
}) {
  const { t } = useTranslation('common')
  const thread = Boolean(item.sharedRequest || item.project?.rootCommentId) && !approval
  const quickReply = interactionReplyTarget(item)
  const Icon = approval ? ShieldCheck : Bot
  const prompt = t(`interactions.${actionPrompt(item, approval, quickReply)}`)
  return (
    <header
      data-testid="interaction-action-summary"
      className="flex max-h-[45%] shrink-0 flex-col overflow-y-auto overscroll-contain border-b border-border px-5 py-3 md:px-6"
    >
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-col gap-2">
        <div className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain p-1">
          <div className="flex items-center gap-2 text-sm text-text-secondary">
            <Icon aria-hidden="true" className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{prompt}</span>
            <InteractionTime timestamp={item.createdAt} testId="interaction-detail-time" />
          </div>
          <h2
            ref={headingRef}
            tabIndex={0}
            data-testid="interaction-question-heading"
            className="whitespace-pre-wrap text-heading-md font-medium leading-relaxed outline-none [overflow-wrap:anywhere] keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
          >
            {item.question}
          </h2>
          {quickReply && (
            <>
              {item.payload.questions?.[0]?.options?.length ? (
                <p className="text-xs text-text-secondary">{t('interactions.quick_reply_hint')}</p>
              ) : null}
              <RuntimeInteractionReply item={item} detail />
            </>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={quickReply ? 'ghost' : 'primary'}
            size="sm"
            data-testid="interaction-open-original"
            onClick={() =>
              openWeworkScheme(thread ? originalUrl : weworkTaskScheme(item.task.address))
            }
          >
            {t(thread ? 'interactions.open_issue' : 'interactions.open_conversation')}
            <ArrowUpRight aria-hidden="true" />
          </Button>
          {discuss}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="interaction-move-to-handled"
            tooltip={t('interactions.move_to_handled_hint')}
            disabled={disabled}
            onClick={() => onDismiss(item.id)}
          >
            <CircleCheck aria-hidden="true" />
            {t('interactions.move_to_handled')}
          </Button>
        </div>
        {dismissFailed && (
          <p role="alert" className="text-sm text-status-error">
            {t('interactions.dismiss_failed')}
          </p>
        )}
      </div>
    </header>
  )
}
