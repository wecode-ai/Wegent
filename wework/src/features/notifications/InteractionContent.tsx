import type { ReactNode, Ref } from 'react'
import { Bot, LockKeyhole, ShieldCheck } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { interactionReplyTarget, RuntimeInteraction } from './runtimeInteractions'

type ReplyTarget = ReturnType<typeof interactionReplyTarget>

function actionPrompt(item: RuntimeInteraction, target: ReplyTarget, approval: boolean) {
  if (item.cached) return 'cached'
  if (approval) return 'review_approval'
  if (item.sharedRequest?.status === 'answering') return 'answer_pending'
  // The issue card owns live assignment and reply controls. The inbox can lag a handoff.
  if (item.sharedRequest?.status === 'pending') return 'shared_reply_in_issue'
  if (!target) return 'needs_action'
  if (target === 'owner') return 'reply_privately'
  if (target === 'thread') return 'reply_in_issue'
  return 'reply_to_assistant'
}

export function InteractionPrompt({
  item,
  target,
  approval = false,
  children,
}: {
  item: RuntimeInteraction
  target: ReplyTarget
  approval?: boolean
  children?: ReactNode
}) {
  const { t } = useTranslation('common')
  const Icon = approval ? ShieldCheck : target === 'owner' ? LockKeyhole : Bot
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm font-normal text-text-secondary">
      <Icon aria-hidden="true" className="size-4 shrink-0" />
      <span data-testid="interaction-prompt" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {t(`interactions.${actionPrompt(item, target, approval)}`)}
      </span>
      {children}
    </div>
  )
}

export function InteractionQuestion({
  children,
  ref,
  testId = 'interaction-question-heading',
  className,
}: {
  children: ReactNode
  ref?: Ref<HTMLHeadingElement>
  testId?: string
  className?: string
}) {
  return (
    <h2
      ref={ref}
      tabIndex={ref ? 0 : undefined}
      data-testid={testId}
      className={cn(
        'whitespace-pre-wrap text-lg font-normal leading-relaxed outline-none [overflow-wrap:anywhere] keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus',
        className
      )}
    >
      {children}
    </h2>
  )
}

export function InteractionActions({
  context,
  discuss,
  original,
  children,
}: {
  context?: ReactNode
  discuss?: ReactNode
  original?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="shrink-0 border-t border-border pt-2">
      <div className="-mx-2 flex flex-wrap items-center gap-1">
        {context}
        {discuss}
        {original}
        {children}
      </div>
    </div>
  )
}
