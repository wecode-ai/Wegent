import type { ReactNode, Ref } from 'react'
import { ArrowUpRight, Bot, CircleCheck, LockKeyhole, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { InteractionTime } from './InteractionTime'
import { RuntimeInteractionReply } from './RuntimeInteractionReply'
import type { interactionReplyTarget, RuntimeInteraction } from './runtimeInteractions'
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

/** Only the active destination owns an input. Threads and approvals use their native controls. */
export function InteractionActionSummary({
  item,
  target,
  discuss,
  approval,
  originalUrl,
  headingRef,
  disabled,
  dismissFailed,
  onDismiss,
}: {
  item: RuntimeInteraction
  target: ReturnType<typeof interactionReplyTarget>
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
  const quickReply = target === 'owner' || target === 'task'
  const Icon = approval ? ShieldCheck : target === 'owner' ? LockKeyhole : Bot
  const prompt = t(`interactions.${actionPrompt(item, approval, target)}`)
  const Surface = target === 'owner' ? 'footer' : 'header'
  return (
    <Surface
      data-testid="interaction-action-summary"
      className={cn(
        'flex min-h-0 flex-col overflow-y-auto overscroll-contain',
        item.project ? 'interaction-issue-actions' : 'px-5 md:px-8',
        target === 'task' ? 'flex-1 py-6 md:pb-[18vh]' : 'max-h-[50%] shrink-0',
        target === 'owner' && 'pb-4 pt-2',
        !quickReply && 'border-b border-border py-3'
      )}
    >
      <div
        className={cn(
          'mx-auto flex w-full flex-col gap-2',
          item.project ? 'desktop-issue-column' : 'max-w-2xl',
          target === 'task' && 'my-auto',
          target === 'owner' &&
            'rounded-2xl border border-border bg-background px-4 pb-2 pt-3 shadow-sm'
        )}
      >
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center gap-2 text-sm text-text-secondary">
            <Icon aria-hidden="true" className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{prompt}</span>
            <InteractionTime timestamp={item.createdAt} testId="interaction-detail-time" />
          </div>
          <h2
            ref={headingRef}
            tabIndex={0}
            data-testid="interaction-question-heading"
            className="whitespace-pre-wrap text-heading-md font-medium leading-snug outline-none [overflow-wrap:anywhere] keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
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
        <div className="-mx-2 flex shrink-0 flex-wrap items-center gap-1">
          <Button
            type="button"
            variant={target ? 'ghost' : 'primary'}
            className={target ? 'gap-1 px-2 font-normal text-text-secondary' : undefined}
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
            className="ml-auto gap-1.5 px-2 font-normal text-text-secondary"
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
    </Surface>
  )
}
