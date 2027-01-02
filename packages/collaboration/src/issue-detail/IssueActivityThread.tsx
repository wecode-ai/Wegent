import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { useState, type HTMLAttributes, type ReactNode } from 'react'
import type { ProjectChatMessage } from '@wegent/chat-core'
import { collapsedIssueActivity } from './issueActivityTimeline'
import { IssueCollapsedActivity } from './IssueActivityFeed'
import { IssueActivityCard } from './IssueActivityPresentation'
import type { IssueActivityThreadModel } from './issueThreads'
import { IssueDiscussionRowContext, type IssueDiscussionRow } from './IssueDiscussionRow'
export * from './issueThreads'

export function IssueActivityThread({
  thread,
  navigation,
  renderMessage,
  executionList,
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
  navigation?: IssueDiscussionRow['navigation']
  executionList?: {
    render(run: IssueActivityThreadModel<ProjectChatMessage>): ReactNode
    anchors: readonly string[]
    expandLabel(count: number): string
  }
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
  const [expanded, setExpanded] = useState(false)
  const replies = thread.displayReplies ?? thread.replies
  const rootId = thread.root.messageId
  const row =
    navigation && thread.discussionAt
      ? { id: rootId, quote: thread.quote, navigation, actions: rootActions }
      : undefined
  const replyRows =
    replies.length > 0 ? (
      <div
        className="task-detail-comment-replies"
        data-testid={repliesTestId ?? `cloud-task-activity-replies-${rootId}`}
      >
        {replies.map((reply) => renderMessage(reply, false))}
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
          data-discussion-row={row ? true : undefined}
          data-testid={
            thread.quote ? `cloud-task-activity-replies-${thread.quote.targetId}` : undefined
          }
        >
          {!row && thread.quote ? (
            <blockquote
              className="ml-9 mb-1 min-w-0 truncate border-l-2 border-border pl-2 text-xs text-text-secondary"
              data-testid={`issue-discussion-quote-${rootId}`}
            >
              <span className="font-medium">{thread.quote.author}</span> {thread.quote.text}
            </blockquote>
          ) : null}
          {row ? (
            <IssueDiscussionRowContext.Provider value={row}>
              {renderMessage(thread.root, true)}
            </IssueDiscussionRowContext.Provider>
          ) : (
            <>
              {renderMessage(thread.root, true)}
              {rootActions}
            </>
          )}
        </div>
        {executionList &&
          thread.executions &&
          collapsedIssueActivity(thread.executions, expanded, executionList.anchors).map(
            (row, index) =>
              row.kind === 'collapsed' ? (
                <IssueCollapsedActivity
                  key={index}
                  testIdSuffix={`-executions-${rootId}-${index}`}
                  firstSequence={row.firstSequence}
                  lastSequence={row.lastSequence}
                  label={executionList.expandLabel(row.count)}
                  onExpand={() => setExpanded(true)}
                />
              ) : row.activity.kind === 'comment' ? (
                executionList.render(row.activity.card)
              ) : null
          )}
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
