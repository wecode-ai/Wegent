import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import type { HTMLAttributes, ReactNode } from 'react'
import type { ProjectChatMessage } from '@wegent/chat-core'
import { IssueActivityCard } from './IssueActivityPresentation'
import type { IssueActivityThreadModel } from './issueThreads'
export * from './issueThreads'

export function IssueActivityThread({
  thread,
  renderMessage,
  rootActions,
  composer,
  variant = 'card',
  events,
  eventLabel,
  eventTestId,
  repliesTestId,
  cardAttributes,
}: {
  thread: IssueActivityThreadModel<ProjectChatMessage>
  renderMessage(message: ProjectChatMessage, root: boolean): ReactNode
  rootActions?: ReactNode
  composer?: ReactNode
  variant?: 'card' | 'timeline'
  events?: ReactNode
  eventLabel?: string
  eventTestId?: string
  repliesTestId?: string
  cardAttributes?: HTMLAttributes<HTMLElement> & {
    'data-testid'?: string
    'data-activity-at'?: string
  }
}) {
  const replies = thread.displayReplies ?? thread.replies
  const rootId = thread.root.messageId
  const replyRows =
    replies.length > 0 ? (
      <div
        className="task-detail-comment-replies"
        data-testid={repliesTestId ?? `cloud-task-activity-replies-${rootId}`}
      >
        {replies.map(reply => renderMessage(reply, false))}
      </div>
    ) : null
  return (
    <div
      className={variant === 'timeline' ? 'task-detail-thread is-timeline' : 'task-detail-thread'}
    >
      <IssueActivityCard
        data-testid={`cloud-task-activity-card-${rootId}`}
        data-has-replies={replies.length > 0 ? 'true' : undefined}
        {...cardAttributes}
      >
        <div
          className="task-detail-comment-root"
          data-testid={
            thread.quote ? `cloud-task-activity-replies-${thread.quote.targetId}` : undefined
          }
        >
          {thread.quote ? (
            <blockquote
              className="ml-9 mb-1 min-w-0 truncate border-l-2 border-border pl-2 text-xs text-text-secondary"
              data-testid={`issue-discussion-quote-${rootId}`}
            >
              <span className="font-medium">{thread.quote.author}</span> {thread.quote.text}
            </blockquote>
          ) : null}
          {renderMessage(thread.root, true)}
          {rootActions}
        </div>
        {replyRows}
        {composer}
      </IssueActivityCard>
      {events ? (
        <CollapsibleRoot className="task-detail-run-events" defaultOpen>
          <CollapsibleTrigger data-testid={eventTestId}>{eventLabel}</CollapsibleTrigger>
          <CollapsiblePanel>
            <div>{events}</div>
          </CollapsiblePanel>
        </CollapsibleRoot>
      ) : null}
    </div>
  )
}
