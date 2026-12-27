import { IssueCommentChildAction } from './IssueCommentChildAction'
import { BrowserIssueReplyComposer } from './BrowserIssueReplyComposer'
import { useBrowserIssueReplies } from './browserIssueRepliesContext'
import type { ExecutionTaskSummary } from './IssueChatMessage'
import {
  messageRuntimeExecutionTarget,
  type RuntimeExecutionTarget,
} from './runtimeExecutionTarget'
import { IssueChatMessage } from './IssueChatMessage'
import { useMemo, type ComponentProps } from 'react'
import { useIssueActivityExecutionStatus } from './useIssueActivityExecutionStatus'
import { IssueThreadReplyComposer } from './IssueThreadReplyComposer'
import { useIssueCommentAttachments, issueCommentBody } from './useIssueCommentAttachments'
import { useIssueMentionCandidates } from './useIssueMentionCandidates'
import type { ProjectChatMention, ProjectChatMessage } from '@wegent/chat-core'
import type { RuntimeTaskAddress } from '@wegent/chat-core/runtime'
import type { CollaborationAttachment, CollaborationExecution, CollaborationIssue } from '../types'
import type { CollaborationAgent, CollaborationMember } from '../types'
import { IssueActivityThread, type IssueActivityThreadModel } from './IssueActivityThread'

function isExecutionMessage(message: ProjectChatMessage) {
  return (
    message.sender.type === 'agent' &&
    (message.metadata.execution_dispatch !== 'comment_only' ||
      message.metadata.collaboration_turn_start === true)
  )
}

function ActivityMessage({
  singleExecution,
  persistedStatus,
  ...props
}: ComponentProps<typeof IssueChatMessage> & {
  singleExecution: boolean
  persistedStatus?: string | null
}) {
  const { status } = useIssueActivityExecutionStatus(
    props.message,
    singleExecution,
    undefined,
    persistedStatus
  )
  return <IssueChatMessage {...props} executionStatus={status ?? undefined} />
}

export function IssueProjectChatThread({
  thread,
  canComment,
  childAssignment,
  onChildComment,
  send,
  translate,
  executionsById,
  currentExecution,
  onOpenExecution,
  requireNativeHistoryGrant = false,
  viewerUserId,
  cancelExternalTask,
  onStopExecution,
  stoppingMessageId,
  onOpenAttachment,
  taskSummaryForMessage,
  singleExecutionForMessage,
  upload,
  remove,
  members,
  memberNames,
  agents,
}: {
  thread: IssueActivityThreadModel<ProjectChatMessage>
  upload?(file: File): Promise<CollaborationAttachment>
  remove?(id: string): Promise<void>
  canComment: boolean
  childAssignment?: import('./useCommentAssignment').CommentAssignment
  onChildComment?(text: string, requestId: string, sourceMessageId: string): Promise<void>
  send(text: string, replyToMessageId: string, mentions?: ProjectChatMention[]): Promise<unknown>
  members?: CollaborationMember[]
  memberNames?: ReadonlyMap<string, string>
  agents?: CollaborationAgent[]
  translate(key: string, fallback?: string, options?: Record<string, string | number>): string
  executionsById: ReadonlyMap<number, CollaborationExecution>
  currentExecution?: Pick<CollaborationIssue, 'execution_id' | 'execution_state'>
  taskSummaryForMessage?(message: ProjectChatMessage): ExecutionTaskSummary | undefined
  singleExecutionForMessage?(message: ProjectChatMessage): boolean
  onOpenAttachment?(id: string, filename: string): void
  onOpenExecution?(target: RuntimeExecutionTarget): void
  requireNativeHistoryGrant?: boolean
  viewerUserId?: string | number | null
  cancelExternalTask?(message: ProjectChatMessage): Promise<void>
  onStopExecution?(messageId: string, address: RuntimeTaskAddress): Promise<void>
  stoppingMessageId?: string | null
}) {
  const runtimeReplies = useBrowserIssueReplies()
  const attachments = useIssueCommentAttachments(upload, remove, thread.root.messageId)
  const mentionCandidates = useIssueMentionCandidates(members ?? [], agents ?? [], translate)
  const mentionTargets = useMemo(() => {
    const seen = new Set<string>()
    const targets: Array<{
      type: 'user' | 'agent'
      id: string
      label: string
    }> = []
    for (const member of members ?? []) {
      const label = member.user_name?.trim()
      if (!label || seen.has(label)) continue
      seen.add(label)
      targets.push({ type: 'user', id: String(member.user_id), label })
    }
    for (const agent of agents ?? []) {
      const label = agent.name?.trim()
      if (!label || seen.has(label)) continue
      seen.add(label)
      targets.push({ type: 'agent', id: String(agent.id), label })
    }
    return targets
  }, [agents, members])
  const rootId = thread.root.messageId
  const displayReplies = thread.displayReplies ?? thread.replies
  const runs = [thread.root, ...displayReplies].filter(isExecutionMessage)
  function renderMessage(message: ProjectChatMessage, eventOnly = false) {
    const executionId = Number(message.metadata.execution_id)
    const execution = executionsById.get(executionId)
    // The activity can arrive before queue details. Never apply the newest
    // attempt's status to a different turn or infer a missing history grant.
    const persistedStatus =
      execution?.display_state ??
      (currentExecution?.execution_id === executionId
        ? currentExecution.execution_state
        : undefined)
    const canReadNativeHistory = !requireNativeHistoryGrant || message.traceState === 'available'
    const target = canReadNativeHistory
      ? messageRuntimeExecutionTarget(message, execution, persistedStatus)
      : null
    const displayedMessage =
      target?.activityMessage ??
      (!canReadNativeHistory && message.runtimeAddress
        ? { ...message, runtimeAddress: null }
        : message)
    const singleExecution = singleExecutionForMessage?.(target?.activityMessage ?? message) ?? false
    const dispatchRole =
      message.metadata.dispatch_role === 'manager' &&
      (message.sender.type === 'agent' || message.metadata.activity_type === 'manager_assignment')
        ? 'manager'
        : message.sender.type === 'agent'
          ? 'member'
          : undefined
    return (
      <div key={message.messageId}>
        <ActivityMessage
          key={message.messageId}
          message={displayedMessage}
          memberNames={memberNames}
          mentionTargets={mentionTargets}
          singleExecution={singleExecution}
          persistedStatus={persistedStatus}
          mine={false}
          compact
          plain
          showInlineExecutionStatus={!eventOnly && isExecutionMessage(message)}
          agentRole={dispatchRole}
          eventOnly={eventOnly}
          taskSummary={taskSummaryForMessage?.(displayedMessage)}
          translate={translate}
          testId={`collaboration-chat-message-${message.messageId}`}
          executionTestId={
            eventOnly
              ? `task-activity-run-execution-badge-${message.messageId}`
              : `cloud-task-activity-execution-badge-${message.messageId}`
          }
          executionAliasTestId={
            execution ? `collaboration-open-execution-${execution.id}` : undefined
          }
          onOpenAttachment={onOpenAttachment}
          onOpenUrl={url => {
            window.open(url, '_blank', 'noopener,noreferrer')
          }}
          onOpenExecution={
            target && onOpenExecution
              ? () => onOpenExecution({ ...target, singleExecution })
              : undefined
          }
          viewerUserId={viewerUserId}
          cancelExternalTask={cancelExternalTask}
          onStopExecution={
            target && onStopExecution
              ? () => void onStopExecution(message.messageId, target.address)
              : undefined
          }
          stopping={stoppingMessageId === message.messageId}
        />
        {!eventOnly && canComment && childAssignment?.createChild && onChildComment && (
          <IssueCommentChildAction
            body={message.content}
            messageId={message.messageId}
            assignment={childAssignment}
            translate={translate}
            onComment={(text, id) => onChildComment(text, id, message.messageId)}
          />
        )}
      </div>
    )
  }
  const activityThread = (
    <IssueActivityThread
      thread={thread}
      renderMessage={message => renderMessage(message)}
      cardAttributes={{
        'data-testid': `collaboration-chat-card-${rootId}`,
      }}
      repliesTestId={`collaboration-chat-replies-${rootId}`}
      composer={
        canComment && runtimeReplies ? (
          <BrowserIssueReplyComposer
            rootId={rootId}
            disabled={!canComment}
            canAttach={Boolean(upload)}
            translate={translate}
            mentionCandidates={mentionCandidates}
          />
        ) : canComment ? (
          <IssueThreadReplyComposer
            rootId={rootId}
            disabled={!canComment}
            attachments={upload ? attachments : undefined}
            mentionCandidates={mentionCandidates}
            translate={translate}
            onSend={async (text, mentions) => {
              await send(
                issueCommentBody(text, attachments.attachments),
                rootId,
                ...(mentions.length ? [mentions] : [])
              )
              return { ok: true }
            }}
            labels={{
              placeholder: translate('todo.reply_placeholder'),
              send: translate('todo.send_message'),
              attach: translate('todo.attach_file'),
              removeAttachment: translate('todo.remove_attachment'),
              uploading: translate('todo.attachments_uploading'),
              sendFailed: translate('todo.send_failed'),
            }}
            testIds={{
              composer: `collaboration-chat-reply-${rootId}`,
              input: `collaboration-chat-reply-input-${rootId}`,
              send: `collaboration-chat-reply-send-${rootId}`,
              attach: `collaboration-chat-attach-${rootId}`,
              file: `collaboration-chat-attach-${rootId}-input`,
              error: `collaboration-chat-reply-error-${rootId}`,
            }}
          />
        ) : null
      }
      eventLabel={translate('todo.execution_count', '{{count}} 条运行动态', {
        count: runs.length,
      })}
      eventTestId={`collaboration-chat-events-${rootId}`}
      events={runs.length ? runs.map(message => renderMessage(message, true)) : null}
    />
  )

  return <div data-testid={`cloud-task-activity-card-${rootId}`}>{activityThread}</div>
}
