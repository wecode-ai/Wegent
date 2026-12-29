import type { ReactNode, Ref } from 'react'
import { ArrowUpRight, Bot, CircleCheck, LockKeyhole, ScrollText, ShieldCheck } from 'lucide-react'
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
  contextButton,
  presentation,
  discuss,
  approval,
  originalUrl,
  headingRef,
  disabled,
  onDismiss,
}: {
  item: RuntimeInteraction
  target: ReturnType<typeof interactionReplyTarget>
  contextButton: ReactNode
  presentation: 'inline' | 'standalone' | 'popover'
  discuss: ReactNode
  approval: boolean
  originalUrl: string
  headingRef: Ref<HTMLHeadingElement>
  disabled: boolean
  onDismiss: (id: string) => void
}) {
  const { t } = useTranslation('common')
  const thread = Boolean(item.sharedRequest || item.project?.rootCommentId) && !approval
  const quickReply = target === 'owner' || target === 'task'
  const Icon = approval ? ShieldCheck : target === 'owner' ? LockKeyhole : Bot
  const prompt = t(`interactions.${actionPrompt(item, approval, target)}`)
  const Surface = target === 'owner' ? 'footer' : 'header'
  const popover = presentation === 'popover'
  const standalone = presentation === 'standalone'
  return (
    <Surface
      data-testid="interaction-action-summary"
      className={cn(
        'flex min-h-0 flex-col overflow-y-auto overscroll-contain',
        popover ? 'px-4 pb-2 pt-3' : item.project ? 'interaction-issue-actions' : 'px-5 md:px-8',
        standalone && 'interaction-focus-panel flex-1',
        presentation === 'inline' &&
          (target === 'task' ? 'flex-1 py-6 md:pb-[18vh]' : 'max-h-[50%] shrink-0'),
        presentation === 'inline' && target === 'owner' && 'pb-4 pt-2',
        !popover && !quickReply && 'border-b border-border py-3'
      )}
    >
      <div
        className={cn(
          'flex w-full flex-col',
          popover ? 'gap-3' : 'gap-2',
          presentation === 'inline' && 'mx-auto',
          !popover && (item.project ? 'desktop-issue-column' : 'max-w-2xl'),
          !popover && target === 'task' && 'my-auto',
          !popover &&
            target === 'owner' &&
            'rounded-2xl border border-border bg-background px-4 pb-2 pt-3 shadow-sm'
        )}
      >
        {standalone && (
          <div className="-mr-2 flex items-center gap-2 text-sm text-text-secondary">
            <span className="min-w-0 flex-1 truncate" title={item.task.task.title}>
              {item.task.task.title}
            </span>
            {contextButton}
          </div>
        )}
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center gap-2 text-sm text-text-secondary">
            <Icon aria-hidden="true" className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{prompt}</span>
            <InteractionTime timestamp={item.createdAt} testId="interaction-detail-time" />
            {presentation === 'inline' && contextButton}
          </div>
          <h2
            ref={headingRef}
            tabIndex={0}
            data-testid="interaction-question-heading"
            className={cn(
              'whitespace-pre-wrap outline-none [overflow-wrap:anywhere] keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus',
              popover || standalone
                ? 'text-lg font-normal leading-relaxed'
                : 'text-heading-md font-medium leading-snug'
            )}
          >
            {item.question}
          </h2>
          {quickReply && <RuntimeInteractionReply item={item} detail />}
        </div>
        <div
          className={cn(
            '-mx-2 flex shrink-0 flex-wrap items-center gap-1',
            popover && 'border-t border-border pt-2'
          )}
        >
          {popover && contextButton}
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
      </div>
    </Surface>
  )
}

export function InteractionContextButton({
  showContext,
  privateReply,
  onToggle,
}: {
  showContext: boolean
  privateReply: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-expanded={showContext}
      data-testid="interaction-show-context"
      className="gap-1.5 px-2 font-normal text-text-secondary"
      onClick={onToggle}
    >
      <ScrollText aria-hidden="true" />
      {t(
        showContext
          ? 'interactions.hide_context'
          : privateReply
            ? 'interactions.view_issue'
            : 'interactions.context'
      )}
    </Button>
  )
}
