import type { ReactNode, Ref } from 'react'
import { ArrowUpRight, CircleCheck, ScrollText } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { InteractionTime } from './InteractionTime'
import { PendingAnswer } from './PendingAnswer'
import {
  hasMultipleQuestions,
  type interactionReplyTarget,
  type RuntimeInteraction,
} from './runtimeInteractions'
import { openWeworkScheme } from './schemeEvents'
import { weworkTaskScheme } from './scheme'
import { InteractionActions, InteractionPrompt, InteractionQuestion } from './InteractionContent'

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
  const thread = Boolean(item.sharedRequest || item.project?.rootCommentId) && !approval
  const quickReply = target === 'owner' || target === 'task'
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
          'flex w-full flex-col gap-3',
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
          </div>
        )}
        <InteractionPrompt item={item} target={target} approval={approval}>
          <InteractionTime timestamp={item.createdAt} testId="interaction-detail-time" />
        </InteractionPrompt>
        <InteractionQuestion
          ref={headingRef}
          className={quickReply && hasMultipleQuestions(item) ? 'sr-only' : undefined}
        >
          {item.question}
        </InteractionQuestion>
        {quickReply && <PendingAnswer key={item.id} item={item} />}
        <InteractionActions
          context={contextButton}
          discuss={discuss}
          original={
            <OpenInteractionSource
              item={item}
              issueUrl={thread ? originalUrl : undefined}
              secondary={Boolean(target)}
            />
          }
        >
          <MoveToHandledButton disabled={disabled} onClick={() => onDismiss(item.id)} />
        </InteractionActions>
      </div>
    </Surface>
  )
}

export function OpenInteractionSource({
  item,
  issueUrl,
  secondary = false,
}: {
  item: RuntimeInteraction
  issueUrl?: string
  secondary?: boolean
}) {
  const { t } = useTranslation('common')
  return (
    <Button
      type="button"
      variant={secondary ? 'ghost' : 'primary'}
      className={secondary ? 'gap-1 px-2 font-normal text-text-secondary' : undefined}
      size="sm"
      data-testid="interaction-open-original"
      onClick={() => openWeworkScheme(issueUrl ?? weworkTaskScheme(item.task.address))}
    >
      {t(issueUrl ? 'interactions.open_issue' : 'interactions.open_conversation')}
      <ArrowUpRight aria-hidden="true" />
    </Button>
  )
}

export function InteractionContextButton({
  showContext,
  privateReply,
  primary = false,
  onToggle,
}: {
  showContext: boolean
  privateReply: boolean
  primary?: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <Button
      variant={primary ? 'primary' : 'ghost'}
      size="sm"
      aria-expanded={showContext}
      data-testid="interaction-show-context"
      className={primary ? undefined : 'gap-1.5 px-2 font-normal text-text-secondary'}
      onClick={onToggle}
    >
      <ScrollText aria-hidden="true" />
      {t(
        showContext
          ? 'interactions.hide_context'
          : privateReply
            ? 'interactions.view_issue'
            : 'interactions.view_context'
      )}
    </Button>
  )
}

export function MoveToHandledButton({
  compact = false,
  disabled,
  onClick,
}: {
  compact?: boolean
  disabled: boolean
  onClick: () => void
}) {
  const { t } = useTranslation('common')
  const label = t('interactions.move_to_handled')
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid="interaction-move-to-handled"
      className={
        compact
          ? 'px-2 text-xs font-normal text-text-secondary'
          : 'ml-auto gap-1.5 px-2 font-normal text-text-secondary'
      }
      aria-label={label}
      tooltip={label + ' · ' + t('interactions.move_to_handled_hint')}
      disabled={disabled}
      onClick={onClick}
    >
      {!compact && <CircleCheck aria-hidden="true" />}
      {label}
    </Button>
  )
}
