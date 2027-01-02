import { isAsyncRequestUserInputPayload } from '@wegent/chat-core/runtime-user-input'
import { Button } from '@/components/ui/button'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import { memo, useState } from 'react'
import { IssueActivityMarkdown, createCollaborationTranslator } from '@wegent/collaboration'
import type { ReactNode, Ref } from 'react'
import { Bot, LockKeyhole, ShieldCheck } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import {
  isBusinessQuestion,
  type interactionReplyTarget,
  type RuntimeInteraction,
} from './runtimeInteractions'

type ReplyTarget = ReturnType<typeof interactionReplyTarget>

function actionPrompt(item: RuntimeInteraction, target: ReplyTarget, approval: boolean) {
  if (target === 'owner') return item.replyLookupFailed ? 'reply_lookup_pending' : 'reply_privately'
  if (item.cached) return 'cached'
  if (approval) return 'review_approval'
  if (
    item.sharedRequest?.status === 'answering' ||
    item.sharedRequest?.delivery_error === 'uncertain'
  )
    return 'answer_pending'
  // The issue card owns live assignment and reply controls. The inbox can lag a handoff.
  if (item.sharedRequest?.status === 'pending')
    return target ? 'shared_reply_in_issue' : 'assignment_required'
  if (!target) {
    if (item.answered) return 'replied'
    if (item.task.workspace.available === false) return 'workspace_unavailable'
    if (item.replyLookupFailed) return 'lookup_failed'
    if (item.replyUnavailable) return 'reply_unavailable'
    if (!isBusinessQuestion(item.payload)) return 'structured_input'
    if (item.project && !isAsyncRequestUserInputPayload(item.payload)) return 'original_turn'
    if (item.source === 'stand_in' && !item.standInOwner) return 'owner_unverified'
    return 'needs_action'
  }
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
  const prompt = actionPrompt(item, target, approval)
  const Icon = approval
    ? ShieldCheck
    : target === 'owner' && !item.replyLookupFailed
      ? LockKeyhole
      : Bot
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm font-normal text-text-secondary">
      {prompt !== 'lookup_failed' && <Icon aria-hidden="true" className="size-4 shrink-0" />}
      <span data-testid="interaction-prompt" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {t(`interactions.${prompt}`)}
      </span>
      {prompt === 'lookup_failed' && <ReloadDiscussion key={item.id} />}
      {children}
    </div>
  )
}

function ReloadDiscussion() {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const [loading, setLoading] = useState(false)
  if (!interactions) return null
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      className="shrink-0 text-xs"
      data-testid="interaction-reload-discussion"
      disabled={loading}
      onClick={async () => {
        setLoading(true)
        try {
          await interactions.refresh()
        } finally {
          setLoading(false)
        }
      }}
    >
      {t(loading ? 'interactions.loading' : 'interactions.reload_discussion')}
    </Button>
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
        'whitespace-pre-wrap text-base font-normal leading-relaxed outline-none [overflow-wrap:anywhere] keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus',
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

export const PendingMessage = memo(function PendingMessage({
  content,
  testId,
}: {
  content: string
  testId?: string
}) {
  const { i18n } = useTranslation('common')
  return (
    <div
      data-testid={testId}
      className="pending-message max-h-[var(--pending-body,min(42dvh,12rem))] overflow-y-auto overscroll-contain text-base leading-relaxed [overflow-wrap:anywhere]"
    >
      <IssueActivityMarkdown
        content={content}
        translate={createCollaborationTranslator(i18n?.language?.startsWith('zh') ? 'zh-CN' : 'en')}
      />
    </div>
  )
})
