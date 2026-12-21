import { isSingleActivityExecution } from '@wegent/chat-core/activity-execution-turn'
import type { RuntimeTaskAddress } from '@wegent/chat-core/runtime'
import { Button as ControlButton } from '../markdown/Button'
import { BrowserIssueActivityTools } from './BrowserIssueActivityTools'
import { BrowserIssueCommentComposer } from './BrowserIssueCommentComposer'
import { BrowserIssueExecution } from './BrowserIssueExecution'
import { BrowserIssueReplies } from './BrowserIssueReplies'
import type { SharedIssueDetailTaskBinding } from './createSharedIssueDetailPort'
import { IssueActivityContent } from './IssueActivityContent'
import { IssueActivityFeed, IssueActivityItems } from './IssueActivityFeed'
import { IssueActivityMarkdown } from './IssueActivityMarkdown'
import { groupIssueTimelineThreads } from './IssueActivityThread'
import { IssueCommentChildAction } from './IssueCommentChildAction'
import { IssueMarkdownProvider } from './IssueMarkdownProvider'
import { IssueProjectChatThread } from './IssueProjectChatThread'
import { issueTaskSummaryForMessage } from './issueTaskSummary'
import { compareIssueTimestamps, issueThreadActivityTimestamp } from './issueTimestamp'
import { IssueWebCommentComposer } from './IssueWebCommentComposer'
import {
  executionRuntimeAddress,
  messageRuntimeExecutionTarget,
  type RuntimeExecutionTarget,
} from './runtimeExecutionTarget'
import { useIssueActivityScroll } from './useIssueActivityScroll'
import { useIssueExecutionCancellation } from './useIssueExecutionCancellation'
import { useIssueProjectChat } from './useIssueProjectChat'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useRef } from 'react'
import { IssueActivityCard, IssueActivityMessage } from './IssueActivityPresentation'

import { isExternalGitProject } from '../workspace-controller/workspaceControllerPaging'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type {
  CollaborationAgent,
  CollaborationAssignment,
  CollaborationComment,
  CollaborationExecution,
  CollaborationIssue,
  CollaborationMember,
  CollaborationProject,
} from '../types'
import { taskExecutionStatusLabel } from './taskBindingPresentation'

import { activityDisplayBody, executionErrorText } from './activityDisplayBody'
import { issueActivityEntries } from './issueActivityEntries'

export function IssueActivityPanel({
  commentActions,
  commentAssignment,
  api,
  issue,
  project,
  onTaskUpdated,
  onTaskRead,
  members,
  agents,
  assignments,
  comments,
  executions,
  canComment,
  canAttach = canComment,
  translate,
  onCommentsChange,
  onError,
  onOpenExecution,
  onOpenAttachment,
  taskBindings = [],
  onOpenTaskConversation,
}: {
  commentActions?: import('./issueCommentActions').CommentIssueActions
  commentAssignment?: import('./useCommentAssignment').CommentAssignment
  api: Pick<SharedWorkspaceApi, 'assignments' | 'comments' | 'activity'> &
    Partial<Pick<SharedWorkspaceApi, 'attachments' | 'runtime' | 'taskBindings' | 'issues' | 'executions'>>
  issue: CollaborationIssue
  project?: CollaborationProject
  onTaskUpdated?(issue: CollaborationIssue): void
  onTaskRead(issue: CollaborationIssue): void
  members: CollaborationMember[]
  agents: CollaborationAgent[]
  assignments: CollaborationAssignment[]
  comments: CollaborationComment[]
  executions: CollaborationExecution[]
  canComment: boolean
  canAttach?: boolean
  translate(key: string, fallback?: string, options?: Record<string, string | number>): string
  onCommentsChange(comments: CollaborationComment[]): void
  onError(): void
  taskBindings?: SharedIssueDetailTaskBinding[]
  onOpenTaskConversation?(binding: SharedIssueDetailTaskBinding): void
  onOpenAttachment?(id: string, filename: string): void
  onOpenExecution?(target: RuntimeExecutionTarget): void
}) {
  const queue = api.executions
  const memberNames = useMemo(
    () =>
      project?.project_store === 'local'
        ? new Map(members.map(member => [String(member.user_id), member.user_name]))
        : undefined,
    [members, project?.project_store]
  )
  const platformTaskBindings = useMemo(
    () => {
      const bindings = new Map<number, SharedIssueDetailTaskBinding>()
      for (const binding of taskBindings) {
        if (
          binding.backend_task_id &&
          binding.loop_item_id === issue.id &&
          binding.cloud_project_id === issue.cloud_project_id
        ) {
          bindings.set(binding.backend_task_id, binding)
        }
      }
      return bindings
    },
    [taskBindings, issue.id, issue.cloud_project_id]
  )
  const latestComments = useRef(comments)
  latestComments.current = comments
  const chat = useIssueProjectChat(api.activity, issue.cloud_project_id, issue.id, issue.version)
  const cancel = useCallback(
    (address: RuntimeTaskAddress) => {
      if (!api.runtime) throw new Error('Runtime execution service is unavailable')
      return api.runtime.cancel(address)
    },
    [api.runtime]
  )
  const cancellation = useIssueExecutionCancellation(
    issue.id,
    cancel,
    translate('activity.task_activity_stop_failed')
  )
  const markActivityRead = useCallback(
    async (sequence: number) => {
      if (!api.issues) return
      onTaskRead(await api.issues.markRead(issue.id, sequence, issue.content_revision))
    },
    [api.issues, issue.id, issue.content_revision, onTaskRead]
  )
  const scroll = useIssueActivityScroll({
    messages: chat.messages,
    loading: chat.loading || Boolean(chat.error),
    issueId: issue.id,
    readSequence: issue.activity_read_sequence ?? 0,
    unread: Boolean(issue.is_unread),
    unreadRevision: issue.is_unread ? (issue.content_revision ?? issue.version) : undefined,
    onReadSequence:
      api.issues && !(project && isExternalGitProject(project)) ? markActivityRead : undefined,
    cardTestIdPrefix: 'collaboration-chat-card-',
  })
  const threads = useMemo(() => groupIssueTimelineThreads(chat.messages), [chat.messages])
  const addressedMessages = useMemo(
    () =>
      chat.messages.map(
        message =>
          messageRuntimeExecutionTarget(
            message,
            executions.find(run => run.id === Number(message.metadata.execution_id))
          )?.activityMessage ?? message
      ),
    [chat.messages, executions]
  )
  // Project chat is the canonical PC activity stream. REST records describe
  // the same work and belong only to hosts without a project-chat transport.
  const entries = useMemo(
    () => (api.activity ? [] : issueActivityEntries(assignments, comments, executions)),
    [api.activity, assignments, comments, executions]
  )
  const timeline = useMemo(
    () =>
      [
        ...threads.map(thread => ({
          kind: 'thread' as const,
          at: issueThreadActivityTimestamp(thread),
          thread,
        })),
        ...entries,
      ].sort(
        (left, right) =>
          compareIssueTimestamps(left.at, right.at) ||
          Number(left.kind === 'thread') - Number(right.kind === 'thread')
      ),
    [threads, entries]
  )
  const content = (
    <IssueMarkdownProvider
      attachments={api.attachments}
      issueId={issue.id}
      projectId={issue.cloud_project_id}
    >
      <IssueActivityFeed
        testId="collaboration-issue-activity"
        listTestId="collaboration-comments"
        listRef={scroll.listRef}
        onOrderChange={scroll.checkVisibleRead}
        translate={translate}
        count={entries.length + chat.messages.length}
        loading={chat.loading}
        error={chat.error ?? cancellation.error}
        emptyDescription={
          issue.assignee_agent_name || issue.assignee_team_name
            ? translate('activity.task_activity_empty_with_ai', undefined, {
                name: issue.assignee_agent_name || issue.assignee_team_name || '',
              })
            : translate('activity.task_activity_empty_without_ai')
        }
        tools={
          <div className="flex items-center gap-2">
            {api.issues ? (
              <BrowserIssueActivityTools
                loadQueue={
                  queue && !issue.invited_only
                    ? () => queue.list(issue.cloud_project_id, { issueId: issue.id, status: 'queued' })
                    : undefined
                }
                key={issue.id}
                api={{ ...api, issues: api.issues }}
                issue={issue}
                project={project}
                agents={agents}
                currentUserId={chat.currentUserId}
                messages={chat.messages}
                onMessages={chat.merge}
                onTaskUpdated={onTaskUpdated}
                translate={translate}
              />
            ) : null}
          </div>
        }
        composer={
          api.runtime &&
          api.activity &&
          api.attachments &&
          api.taskBindings &&
          api.issues &&
          project ? (
            <BrowserIssueCommentComposer
              issueActions={commentActions}
              assignment={commentAssignment}
              key={issue.id}
              api={{
                attachments: api.attachments,
                taskBindings: api.taskBindings,
                issues: api.issues,
              }}
              runtime={api.runtime}
              client={api.activity}
              project={project}
              issue={issue}
              agents={agents}
              members={members}
              messages={chat.messages}
              canComment={canComment}
              canAttach={canAttach}
              loading={chat.loading}
              translate={translate}
              onMessages={chat.merge}
              onCommentPersisted={message => {
                scroll.followCard(message.messageId)
                scroll.scrollToLatestActivity()
              }}
              onTaskUpdated={onTaskUpdated}
            />
          ) : (
            <IssueWebCommentComposer
              issueActions={commentActions}
              assignment={commentAssignment}
              key={issue.id}
              issueId={issue.id}
              attachmentApi={api.attachments}
              canComment={canComment}
              canAttach={canAttach}
              loading={chat.loading}
              members={members}
              agents={agents}
              translate={translate}
              send={async (body, mentions) => {
                if (api.activity) {
                  await chat.send(body, undefined, mentions)
                  return
                }
                return api.comments.create(issue.id, body)
              }}
              onSent={comment => onCommentsChange([...comments, comment])}
              onError={onError}
            />
          )
        }
      >
        <div className="flex flex-col">
          <IssueActivityItems items={timeline}>
            {entry => {
              if (entry.kind === 'thread')
                return (
                  <IssueProjectChatThread
                    key={`thread:${entry.thread.root.messageId}`}
                    thread={entry.thread}
                    canComment={canComment}
                    childAssignment={commentAssignment}
                    onChildComment={
                      api.activity
                        ? async (text, requestId, sourceMessageId) => {
                            const message = await api.activity!.send({
                              projectId: issue.cloud_project_id,
                              taskId: issue.id,
                              clientMessageId: requestId,
                              text,
                              replyToMessageId: sourceMessageId,
                              model: null,
                              mentions: [],
                            })
                            chat.merge([message])
                          }
                        : undefined
                    }
                    send={chat.send}
                    members={members}
                    memberNames={memberNames}
                    agents={agents}
                    upload={
                      canAttach && api.attachments
                        ? file => api.attachments!.upload(issue.id, file)
                        : undefined
                    }
                    remove={api.attachments ? id => api.attachments!.remove(id) : undefined}
                    translate={translate}
                    executions={executions}
                    platformTaskBindings={platformTaskBindings}
                    singleExecutionForMessage={message =>
                      isSingleActivityExecution(addressedMessages, message)
                    }
                    taskSummaryForMessage={message =>
                      issueTaskSummaryForMessage(
                        message,
                        taskBindings,
                        issue.title,
                        onOpenTaskConversation
                      )
                    }
                    onOpenExecution={onOpenExecution}
                    requireNativeHistoryGrant={project?.project_store === 'backend'}
                    onStopExecution={api.runtime ? cancellation.stop : undefined}
                    stoppingMessageId={cancellation.stoppingMessageId}
                    onOpenAttachment={onOpenAttachment}
                  />
                )
              const id =
                entry.kind === 'comment'
                  ? entry.comment.id
                  : entry.kind === 'assignment'
                    ? entry.assignment.id
                    : String(entry.run.id)
              const author =
                entry.kind === 'comment'
                  ? entry.comment.author
                  : entry.kind === 'assignment'
                    ? entry.assignment.automation?.rule_name ||
                      entry.assignment.created_by_user_name ||
                      translate('todo.someone', '项目成员')
                    : translate('todo.execution_run', '执行任务')
              const content =
                entry.kind === 'comment'
                  ? activityDisplayBody(entry.comment.body, '')
                  : entry.kind === 'assignment'
                    ? activityDisplayBody(
                        entry.assignment.body,
                        `${translate('todo.assigned_to', '分配给')} @${entry.assignment.target_name}`
                      )
                    : null
              const boundTask =
                entry.kind === 'run'
                  ? taskBindings.find(
                      binding =>
                        binding.device_id === entry.run.runtime_device_id &&
                        binding.task_id === entry.run.runtime_task_id
                    )
                  : undefined
              const canOpenBoundTask =
                project?.project_store !== 'backend' ||
                (boundTask && boundTask.task_user_id > 0 && boundTask.task_user_id === project.current_user_id)
              return (
                <IssueActivityCard key={`${entry.kind}:${id}`}>
                  <IssueActivityMessage
                    data-testid={
                      entry.kind === 'assignment'
                        ? `collaboration-assignment-${id}`
                        : entry.kind === 'run'
                          ? `collaboration-run-${id}`
                          : `collaboration-comment-${id}`
                    }
                    author={author}
                    createdAt={entry.at}
                    agent={entry.kind === 'run'}
                  >
                    {entry.kind === 'run' ? (
                      <>
                        <div className="task-detail-thread-task-link">
                          <ControlButton
                            variant="unstyled"
                            type="button"
                            className="task-detail-ai-run-open-task"
                            data-testid={`collaboration-open-task-${entry.run.id}`}
                            onClick={() => {
                              if (boundTask && canOpenBoundTask) onOpenTaskConversation?.(boundTask)
                            }}
                            disabled={!canOpenBoundTask || !boundTask || !onOpenTaskConversation}
                          >
                            {entry.run.task_title}
                          </ControlButton>
                          <ControlButton
                            variant="unstyled"
                            type="button"
                            className="task-detail-ai-run-open-task"
                            data-testid={`collaboration-open-execution-${entry.run.id}`}
                            disabled={!canOpenBoundTask || !onOpenExecution || !executionRuntimeAddress(entry.run)}
                            onClick={() => {
                              const address = executionRuntimeAddress(entry.run)
                              if (address && canOpenBoundTask)
                                onOpenExecution?.({
                                  address,
                                  taskTitle: entry.run.task_title,
                                  senderName: author,
                                  runId: String(entry.run.id),
                                  runStatus: entry.run.display_state,
                                })
                            }}
                          >
                            {taskExecutionStatusLabel(entry.run.display_state, translate)}
                          </ControlButton>
                        </div>
                        {entry.run.error_message ? (
                          <p
                            className="text-error"
                            data-testid={`collaboration-run-error-${entry.run.id}`}
                          >
                            {executionErrorText(entry.run.error_message, translate)}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <IssueActivityContent
                        messageId={id}
                        expandLabel={translate('todo.expand_content')}
                        collapseLabel={translate('todo.collapse_content')}
                      >
                        <IssueActivityMarkdown
                          translate={translate}
                          content={content ?? ''}
                          onOpenAttachment={onOpenAttachment}
                        />
                      </IssueActivityContent>
                    )}
                  </IssueActivityMessage>
                  {entry.kind === 'comment' && canComment && commentAssignment?.createChild ? (
                    <IssueCommentChildAction
                      body={entry.comment.body}
                      messageId={entry.comment.id}
                      assignment={commentAssignment}
                      translate={translate}
                      onComment={async text => {
                        const saved = await api.comments.create(issue.id, text)
                        const next = [
                          ...latestComments.current.filter(comment => comment.id !== saved.id),
                          saved,
                        ]
                        latestComments.current = next
                        onCommentsChange(next)
                      }}
                    />
                  ) : null}
                </IssueActivityCard>
              )
            }}
          </IssueActivityItems>
        </div>
      </IssueActivityFeed>
    </IssueMarkdownProvider>
  )
  return api.runtime &&
    api.activity &&
    api.attachments &&
    api.taskBindings &&
    api.issues &&
    project ? (
    <BrowserIssueExecution key={issue.id} runtime={api.runtime}>
      <BrowserIssueReplies
        key={issue.id}
        api={{
          attachments: api.attachments,
          taskBindings: api.taskBindings,
          issues: api.issues,
        }}
        runtime={api.runtime}
        client={api.activity}
        project={project}
        issue={issue}
        agents={agents}
        messages={chat.messages}
        onMessages={chat.merge}
        onTaskUpdated={onTaskUpdated}
        onReplyPersisted={rootId => {
          scroll.followCard(rootId)
          scroll.revealCardBottom(rootId)
        }}
        canComment={canComment}
        translate={translate}
      >
        {content}
      </BrowserIssueReplies>
    </BrowserIssueExecution>
  ) : (
    content
  )
}
