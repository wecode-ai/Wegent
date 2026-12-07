import { LOCAL_USER } from '@/api/local/localSession'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { IssueCommentChildAction } from '@wegent/collaboration'
import { ArrowDown } from 'lucide-react'
import { Fragment, useContext, useMemo, useState, type ComponentProps } from 'react'
import { IssueAssignmentReceiptStatus } from './IssueAssignmentReceipts'
import { Button } from '@wegent/collaboration/markdown/Button'
import { IssueHumanRequests } from './IssueHumanRequests'
import { IssuePendingApprovals } from './IssuePendingApprovals'
import { IssueDiscussionControls, IssueDiscussionHistory } from './IssueDiscussionControls'
import { IssueManagerEvent } from './IssueManagerEvent'
import { IssueReplyContext } from './IssueReplyContext'
import { issueReplyCopy } from './issueReplyCopy'
import { issueMessageActionLayout, issueMessageMarkdownForCopy } from './issueMessageCopy'
import { IssueTimelineActions } from './IssueTimelineActions'
import { boundCardSessionAddress } from './taskActivityHelpers'

import { issueActivityRole } from './issueActivityRole'

import {
  IssueActivityFeed,
  IssueActivityThread,
  IssueActivityTimelineRows,
} from '@wegent/collaboration'

import { IssueActivityTools } from '@wegent/collaboration/issue-detail/IssueActivityTools'

import { copyTextToClipboard } from '@/lib/clipboard'

import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'

import { cn } from '@/lib/utils'

import { ChatInput } from '@/components/chat/ChatInput'
import { ConversationQueuePanel } from '@/components/chat/ConversationQueuePanel'
import { DESKTOP_MESSAGE_LIST_CLASS } from '@/components/layout/desktopChatLayout'

import { CardCommentComposer } from './CardCommentComposer'
import { RuntimeTaskExecutionOverlay } from './RuntimeTaskExecutionOverlay'
import { TaskCommentComposer } from './TaskCommentComposer'

import { IssueChangeRequestBadges } from '@/features/change-requests/IssueChangeRequestBadges'
import { ChatMessage } from './TaskActivityMessage'
import { resolveMessageRunStatus } from './taskActivityMessageUtils'
import { memberNameById } from './todoShared'

import type { TaskActivityViewProps } from './taskActivityTypes'
import { useTaskActivityController } from './useTaskActivityController'
export type { StartHumanTaskFromReplyInput } from './taskActivityTypes'
function TaskActivityContent(props: TaskActivityViewProps) {
  const {
    acceptTask,
    activeUserId,
    activity,
    activityEntries,
    activityScope,
    activityTranslate,
    approveTaskRun,
    assignedAgent,
    beginReply,
    canApproveCurrentRun,
    cancellation,
    cancellingMessageId,
    cardReplyLabel,
    chatCurrentUserId,
    client,
    commentActions,
    commentAssignment,
    commentProjectChat,
    commentProjectWork,
    compact,
    currentReceipts,
    currentUserId,
    deviceNameForMessage,
    discussion,
    discussionAuthor,
    discussionFilter,
    error,
    executionBinding,
    executionDetail,
    flashedCommentId,
    focusedActivityId,
    humanDispatchForCard,
    issueTimeline,
    latestAssignment,
    linear,
    listRef,
    loading,
    localProjects,
    members,
    mentionCandidates,
    messageRuntimeAddress,
    newCommentDraft,
    notificationComposer,
    onOpenRuntimeTask,
    onOpenTask,
    onStartHumanTaskFromReply,
    project,
    projectDeliveryApi,
    projectLocation,
    projectMembers,
    rail,
    refreshVisibility,
    readError,
    rejectTaskRun,
    requestDialogs,
    replyComposerRef,
    replyContextKind,
    replyHumanDispatch,
    replyQueue,
    replySessionAddress,
    replyTarget,
    rerunTaskAi,
    sendCardReply,
    sendNewComment,
    sending,
    services,
    setExecutionDetail,
    setDiscussionAuthor,
    setDiscussionFilter,
    setExpandedActivityScope,
    setNewCommentDraft,
    setReplyTarget,
    stopRuntimeTask,
    submitTimelineComment,
    t,
    task,
    taskBindings,
    taskSummaryForMessage,
    threadMessages,
    visibleActivity,
    viewingFilteredDiscussion,
  } = useTaskActivityController(props)
  const [jumpedToUnread, setJumpedToUnread] = useState(false)
  const [revealedReplyRoot, setRevealedReplyRoot] = useState<string>()
  const discussionLayout = linear && issueTimeline
  const unreadCount = discussion.unreadMessageIds.size
  const creator =
    task.created_by_user_name ||
    memberNameById(projectMembers, task.created_by_user_id) ||
    t('todo.status_history_system')
  const memberName = (userId: number | null) => memberNameById(projectMembers, userId)
  const renderAssignmentDetails: ComponentProps<
    typeof IssueActivityTimelineRows
  >['renderAssignmentDetails'] = activity =>
    activity === latestAssignment &&
    activity.entry.action !== 'unassign' &&
    activity.entry.to_type === 'user' &&
    currentReceipts?.assigneeUserId != null &&
    activity.entry.to_id === String(currentReceipts.assigneeUserId) ? (
      <span
        data-testid="issue-assignment-activity-receipts"
        className="inline-flex items-center gap-1 text-xs text-text-muted"
        aria-live="polite"
      >
        <IssueAssignmentReceiptStatus
          {...currentReceipts}
          currentUserId={activeUserId ?? undefined}
        />
      </span>
    ) : null
  const unreadBoundary = (rootId: string) =>
    discussionLayout && !viewingFilteredDiscussion && rootId === discussion.firstUnreadRootId ? (
      <div className="task-detail-unread-divider" data-testid="issue-discussion-unread-divider">
        <span className="task-detail-unread-dot" aria-hidden="true" />
        {activityTranslate('activity.issue_discussion_new')}
      </div>
    ) : null
  const showUnread = () => {
    setJumpedToUnread(true)
    setExpandedActivityScope(activityScope)
    requestAnimationFrame(() => {
      listRef.current
        ?.querySelector('[data-testid="issue-discussion-unread-divider"]')
        ?.scrollIntoView({ block: 'center' })
    })
  }
  const memberNames = useMemo(
    () =>
      projectLocation === 'local'
        ? new Map(members.map(member => [String(member.user_id), member.user_name]))
        : undefined,
    [members, projectLocation]
  )
  const renderCommentChildAction = (message: ProjectChatMessage) =>
    issueTimeline && commentAssignment?.createChild && client && message.content.trim() ? (
      <IssueCommentChildAction
        body={message.content}
        messageId={message.messageId}
        assignment={commentAssignment}
        translate={activityTranslate}
        onComment={async (text, requestId) => {
          const notice = await client.send({
            projectId: project.id,
            taskId: task.id,
            clientMessageId: requestId,
            text,
            replyToMessageId: message.messageId,
            model: null,
            mentions: [],
          })
          activity.receiveMessages([notice])
        }}
      />
    ) : null
  const renderActivityMessage = (
    message: ProjectChatMessage,
    { eventOnly = false, isRoot = false }: { eventOnly?: boolean; isRoot?: boolean } = {}
  ) => {
    const role = issueActivityRole(message)
    const agentRole = role
    const address = messageRuntimeAddress(message)
    const binding = address
      ? taskBindings.find(
          item => item.device_id === address.deviceId && item.task_id === address.taskId
        )
      : undefined
    const copyMarkdown = issueMessageMarkdownForCopy(message, eventOnly)
    const actionLayout = issueMessageActionLayout({
      eventOnly,
      isRoot,
      issueTimeline,
      markdown: copyMarkdown,
    })
    const childAction = actionLayout.showInlineChildAction
      ? renderCommentChildAction(message)
      : null
    return (
      <div key={message.messageId}>
        <ChatMessage
          key={message.messageId}
          message={message}
          memberNames={memberNames}
          executionTurnId={executionBinding.getTurnId(message)}
          flash={message.messageId === flashedCommentId}
          mine={
            message.sender.type === 'user' &&
            String(message.sender.id) === String(chatCurrentUserId ?? currentUserId ?? '')
          }
          compact
          plain
          discussion={
            discussionLayout && !eventOnly
              ? {
                  unread: discussion.unreadMessageIds.has(message.messageId),
                  mentioned: discussion.mentionedMessageIds.has(message.messageId),
                }
              : undefined
          }
          showInlineExecutionStatus={issueTimeline}
          agentRole={agentRole}
          allowBackendExecutionFallback={!issueTimeline}
          eventOnly={eventOnly}
          taskAiState={task.ai_state}
          executionDeviceName={deviceNameForMessage(message)}
          taskSummary={taskSummaryForMessage(message)}
          onOpenExecution={
            address && onOpenRuntimeTask
              ? () => onOpenRuntimeTask(address)
              : issueTimeline
                ? binding && onOpenTask
                  ? () => onOpenTask(binding)
                  : undefined
                : address
                  ? () =>
                      setExecutionDetail({
                        address,
                        messageId: message.messageId,
                        senderName: message.sender.name,
                        runId:
                          typeof message.metadata.run_id === 'string'
                            ? message.metadata.run_id
                            : null,
                        modelName:
                          typeof message.metadata.model === 'string'
                            ? message.metadata.model
                            : null,
                        runStatus: resolveMessageRunStatus(task.ai_state, message),
                      })
                  : undefined
          }
          onStopExecution={address ? () => void stopRuntimeTask(message) : undefined}
          stopping={cancellingMessageId === message.messageId}
        />
        {actionLayout.showInlineActions && (actionLayout.showInlineCopy || childAction) ? (
          <IssueTimelineActions
            rootId={message.messageId}
            copy={
              actionLayout.showInlineCopy && copyMarkdown
                ? {
                    label: t('workbench.task_activity_copy'),
                    copiedLabel: t('workbench.task_activity_copied'),
                    failedLabel: t('workbench.task_activity_copy_failed'),
                    getContent: () => copyMarkdown,
                    copyText: copyTextToClipboard,
                  }
                : undefined
            }
          >
            {childAction}
          </IssueTimelineActions>
        ) : null}
      </div>
    )
  }
  return (
    <>
      <IssueChangeRequestBadges api={services.deviceApi} badges={task.badges ?? []} />
      <IssuePendingApprovals
        projectId={String(project.id)}
        issueId={task.id}
        store={projectLocation === 'local' ? 'local' : 'backend'}
        translate={activityTranslate}
      />
      <IssueHumanRequests
        key={`${projectLocation}:${project.id}:${task.id}`}
        services={services}
        projectId={String(project.id)}
        issueId={task.id}
        store={projectLocation === 'local' ? 'local' : 'backend'}
        userId={activeUserId ?? undefined}
        members={members}
      />
      {requestDialogs}
      <IssueActivityFeed
        mode={linear ? 'linear' : rail ? 'rail' : 'document'}
        testId={`cloud-task-activity-${task.id}`}
        listTestId="cloud-task-activity-list"
        listRef={listRef}
        translate={activityTranslate}
        count={
          discussionLayout
            ? discussion.comments.length
            : issueTimeline
              ? activityEntries.length
              : threadMessages.length
        }
        heading={discussionLayout ? activityTranslate('activity.issue_discussion') : undefined}
        countSummary={
          discussionLayout && discussion.threadCount > 0 ? (
            <span className="task-detail-discussion-count">
              {discussion.threadCount}
              {unreadCount ? (
                <span>
                  {' '}
                  ·{' '}
                  {activityTranslate('activity.issue_discussion_unread_count', undefined, {
                    count: unreadCount,
                  })}
                </span>
              ) : null}
            </span>
          ) : undefined
        }
        emptyTitle={
          discussionLayout
            ? activityTranslate(
                viewingFilteredDiscussion
                  ? 'activity.issue_discussion_empty'
                  : 'activity.issue_discussion_no_messages'
              )
            : undefined
        }
        floatingAction={
          discussionLayout && !!unreadCount && !viewingFilteredDiscussion && !jumpedToUnread ? (
            <Button
              variant="primary"
              size="sm"
              type="button"
              className="task-detail-discussion-jump"
              data-testid="issue-discussion-jump-unread"
              onClick={showUnread}
            >
              <ArrowDown size={14} aria-hidden="true" />
              {activityTranslate('activity.issue_discussion_jump_unread', undefined, {
                count: unreadCount,
              })}
            </Button>
          ) : undefined
        }
        afterList={
          discussionLayout ? (
            <IssueDiscussionHistory
              key={activityScope}
              history={discussion.history}
              creator={creator}
              memberName={memberName}
              translate={activityTranslate}
              renderAssignmentDetails={renderAssignmentDetails}
            />
          ) : null
        }
        loading={loading}
        error={cancellation.error ?? readError}
        emptyDescription={
          discussionLayout && viewingFilteredDiscussion
            ? ''
            : assignedAgent
              ? activityTranslate('activity.task_activity_empty_with_ai', undefined, {
                  name: assignedAgent.name,
                })
              : activityTranslate('activity.task_activity_empty_without_ai')
        }
        tools={
          <div className="task-detail-discussion-tools">
            {discussionLayout && discussion.threadCount > 0 ? (
              <IssueDiscussionControls
                authors={discussion.authors}
                author={discussionAuthor}
                filter={discussionFilter}
                mentionCount={discussion.mentionedMessageIds.size}
                onAuthorChange={setDiscussionAuthor}
                onFilterChange={setDiscussionFilter}
                translate={activityTranslate}
              />
            ) : null}
            <IssueActivityTools
              task={task}
              assignedAgent={assignedAgent}
              canApprove={canApproveCurrentRun}
              running={sending}
              translate={activityTranslate}
              copyText={copyTextToClipboard}
              onApprove={projectDeliveryApi ? () => void approveTaskRun() : undefined}
              onReject={projectDeliveryApi ? () => void rejectTaskRun() : undefined}
              onAccept={projectDeliveryApi ? () => void acceptTask() : undefined}
              onRun={client ? () => void rerunTaskAi() : undefined}
            />
          </div>
        }
        composer={
          issueTimeline && (linear || client?.executeTaskComment) ? (
            <div
              ref={replyComposerRef}
              {...(replyTarget
                ? {
                    id: 'issue-reply-composer',
                    'data-testid': 'issue-reply-composer',
                  }
                : {})}
            >
              {replyTarget ? (
                <IssueReplyContext
                  kind={replyContextKind}
                  name={replyTarget.root.sender.name}
                  content={replyTarget.root.content}
                  taskTitle={replyHumanDispatch?.taskTitle}
                  onCancel={() => setReplyTarget(null)}
                />
              ) : null}
              <TaskCommentComposer
                issueActions={!replyTarget ? commentActions : undefined}
                assignment={!replyTarget ? commentAssignment : undefined}
                predictionAddress={replySessionAddress}
                key={task.id}
                value={notificationComposer?.draft ?? newCommentDraft}
                onChange={value => {
                  setNewCommentDraft(value)
                  notificationComposer?.setDraft(value)
                }}
                onSubmit={submitTimelineComment}
                disabled={!client || notificationComposer?.disabled === true}
                sending={sending || notificationComposer?.busy === true}
                error={
                  notificationComposer?.error ??
                  error ??
                  (!client ? t('workbench.project_chat_cloud_required') : null)
                }
                mentionCandidates={mentionCandidates}
                translate={activityTranslate}
                controls={commentProjectChat}
                projectWork={commentProjectWork}
                serverExecution={Boolean(client?.executeTaskComment)}
                placeholder={
                  replyTarget ? t(issueReplyCopy[replyContextKind].placeholder) : undefined
                }
              />
            </div>
          ) : (
            <>
              {linear || client?.executeTaskComment ? (
                <TaskCommentComposer
                  issueActions={commentActions}
                  assignment={commentAssignment}
                  key={task.id}
                  value={newCommentDraft}
                  onChange={setNewCommentDraft}
                  onSubmit={sendNewComment}
                  disabled={!client}
                  sending={sending}
                  error={error ?? (!client ? t('workbench.project_chat_cloud_required') : null)}
                  mentionCandidates={mentionCandidates}
                  translate={activityTranslate}
                  controls={commentProjectChat}
                  projectWork={commentProjectWork}
                  serverExecution={Boolean(client?.executeTaskComment)}
                />
              ) : (
                <div className="task-detail-comment-chat-input">
                  <ChatInput
                    predictionAddress={null}
                    value={newCommentDraft}
                    disabled={!client}
                    onChange={setNewCommentDraft}
                    onSubmit={() => void sendNewComment(newCommentDraft.trim(), [])}
                    submitDisabled={!newCommentDraft.trim() || sending}
                    error={error ?? (!client ? t('workbench.project_chat_cloud_required') : null)}
                    placeholder={
                      assignedAgent
                        ? t('workbench.task_activity_ai_placeholder', { name: assignedAgent.name })
                        : t('workbench.task_activity_placeholder')
                    }
                    variant="desktop"
                    projectChat={commentProjectChat}
                    projectWork={commentProjectWork}
                    showProjectWorkBar={localProjects.length > 0}
                    inputTestId="cloud-task-activity-composer"
                  />
                </div>
              )}
            </>
          )
        }
      >
        {linear ? (
          <IssueActivityTimelineRows
            rows={visibleActivity}
            creator={creator}
            memberName={memberName}
            translate={activityTranslate}
            expandLabel={count => t('personalHome.expandActivity', { count })}
            onExpand={() => setExpandedActivityScope(activityScope)}
            renderAssignmentDetails={renderAssignmentDetails}
            renderComment={card => {
              const rootId = card.root.messageId
              const role = issueActivityRole(card.root)
              if (
                issueTimeline &&
                role === 'manager' &&
                card.root.metadata.activity_type !== 'manager_status_comment'
              ) {
                const address = messageRuntimeAddress(card.root)
                const binding = address
                  ? taskBindings.find(
                      item => item.device_id === address.deviceId && item.task_id === address.taskId
                    )
                  : undefined
                const canReply = humanDispatchForCard(card) && onStartHumanTaskFromReply
                return (
                  <Fragment key={rootId}>
                    {unreadBoundary(rootId)}
                    <div data-testid={`cloud-task-activity-card-${rootId}`}>
                      <div data-activity-sequence={card.root.sequenceNumber}>
                        <IssueManagerEvent
                          message={card.root}
                          task={task}
                          onOpenExecution={
                            address && onOpenRuntimeTask
                              ? () => onOpenRuntimeTask(address)
                              : binding && onOpenTask
                                ? () => onOpenTask(binding)
                                : undefined
                          }
                        />
                      </div>
                      <div data-testid={`cloud-task-activity-replies-${rootId}`}>
                        {card.replies.map(reply => renderActivityMessage(reply))}
                      </div>
                      <IssueTimelineActions
                        rootId={rootId}
                        reply={
                          canReply
                            ? {
                                label: cardReplyLabel(card),
                                active: replyTarget?.root.messageId === rootId,
                                onClick: () => beginReply(card),
                              }
                            : undefined
                        }
                      >
                        {renderCommentChildAction(card.root)}
                      </IssueTimelineActions>
                    </div>
                  </Fragment>
                )
              }
              const executions = [card.root, ...card.replies].filter(
                message => message.sender.type === 'agent'
              )
              const rootCopyMarkdown = issueMessageMarkdownForCopy(card.root)
              return (
                <Fragment key={rootId}>
                  {unreadBoundary(rootId)}
                  <IssueActivityThread
                    thread={card}
                    renderMessage={(message, isRoot) => renderActivityMessage(message, { isRoot })}
                    variant={issueTimeline ? 'timeline' : 'card'}
                    replySummary={
                      discussionLayout
                        ? {
                            translate: activityTranslate,
                            unreadIds: discussion.unreadMessageIds,
                            onToggle: refreshVisibility,
                            revealId:
                              revealedReplyRoot === rootId
                                ? rootId
                                : (focusedActivityId ?? undefined),
                          }
                        : undefined
                    }
                    composer={
                      <>
                        <div data-testid={`cloud-task-activity-card-queue-${rootId}`}>
                          <ConversationQueuePanel
                            queuedMessages={replyQueue.messages(rootId)}
                            guidanceMessages={[]}
                            onCancelQueuedMessage={id => replyQueue.cancel(rootId, id)}
                          />
                        </div>
                        {issueTimeline ? (
                          <IssueTimelineActions
                            rootId={rootId}
                            reply={{
                              label: cardReplyLabel(card),
                              active: replyTarget?.root.messageId === rootId,
                              onClick: () => {
                                setRevealedReplyRoot(rootId)
                                beginReply(card)
                              },
                            }}
                            copy={
                              rootCopyMarkdown
                                ? {
                                    label: t('workbench.task_activity_copy'),
                                    copiedLabel: t('workbench.task_activity_copied'),
                                    failedLabel: t('workbench.task_activity_copy_failed'),
                                    getContent: () => rootCopyMarkdown,
                                    copyText: copyTextToClipboard,
                                  }
                                : undefined
                            }
                          >
                            {renderCommentChildAction(card.root)}
                          </IssueTimelineActions>
                        ) : (
                          <CardCommentComposer
                            predictionAddress={boundCardSessionAddress(card, taskBindings)}
                            rootId={rootId}
                            projectId={project.id}
                            disabled={!client}
                            placeholder={t(
                              issueReplyCopy[
                                boundCardSessionAddress(card, taskBindings)
                                  ? 'execution'
                                  : 'discussion'
                              ].placeholder
                            )}
                            aiError={replyQueue.error(rootId)}
                            mentionCandidates={mentionCandidates}
                            translate={activityTranslate}
                            onSend={(text, mentions, attachments) =>
                              sendCardReply(card, text, mentions, attachments)
                            }
                          />
                        )}
                      </>
                    }
                    events={
                      !issueTimeline && executions.length
                        ? executions.map(message =>
                            renderActivityMessage(message, { eventOnly: true })
                          )
                        : null
                    }
                    eventLabel={t('workbench.task_activity_execution_count', {
                      count: executions.length,
                    })}
                    eventTestId={`task-activity-events-toggle-${rootId}`}
                  />
                </Fragment>
              )
            }}
          />
        ) : (
          <div
            className={
              rail
                ? 'flex flex-col divide-y divide-border/70 pb-4'
                : cn(DESKTOP_MESSAGE_LIST_CLASS, 'flex flex-col gap-4 pb-4 pt-5')
            }
          >
            {threadMessages.map(message => {
              const runtimeAddress = messageRuntimeAddress(message)
              return (
                <ChatMessage
                  key={message.messageId}
                  message={message}
                  memberNames={memberNames}
                  executionTurnId={executionBinding.getTurnId(message)}
                  flash={message.messageId === flashedCommentId}
                  mine={
                    message.sender.type === 'user' &&
                    String(message.sender.id) === String(chatCurrentUserId ?? currentUserId ?? '')
                  }
                  compact={compact}
                  taskAiState={task.ai_state}
                  executionDeviceName={deviceNameForMessage(message)}
                  taskSummary={taskSummaryForMessage(message)}
                  onOpenExecution={
                    runtimeAddress
                      ? () => {
                          if (onOpenRuntimeTask) {
                            onOpenRuntimeTask(runtimeAddress)
                            return
                          }
                          setExecutionDetail({
                            address: runtimeAddress,
                            messageId: message.messageId,
                            senderName: message.sender.name,
                            runId:
                              typeof message.metadata.run_id === 'string'
                                ? message.metadata.run_id
                                : null,
                            modelName:
                              typeof message.metadata.model === 'string'
                                ? message.metadata.model
                                : null,
                            runStatus: resolveMessageRunStatus(task.ai_state, message),
                          })
                        }
                      : undefined
                  }
                  onStopExecution={runtimeAddress ? () => void stopRuntimeTask(message) : undefined}
                  stopping={cancellingMessageId === message.messageId}
                />
              )
            })}
          </div>
        )}
      </IssueActivityFeed>
      {executionDetail ? (
        <RuntimeTaskExecutionOverlay
          key={JSON.stringify([
            executionDetail.address.deviceId,
            executionDetail.address.taskId,
            executionDetail.messageId,
          ])}
          address={
            projectLocation === 'local'
              ? executionDetail.address
              : {
                  ...executionDetail.address,
                  projectSession: { projectId: String(project.id), issueId: task.id },
                }
          }
          {...executionBinding.overlay}
          senderName={executionDetail.senderName}
          runId={executionDetail.runId}
          modelName={executionDetail.modelName}
          runStatus={
            executionBinding.overlay.activityMessage
              ? resolveMessageRunStatus(task.ai_state, executionBinding.overlay.activityMessage)
              : executionDetail.runStatus
          }
          onClose={() => setExecutionDetail(null)}
        />
      ) : null}
    </>
  )
}

export function TaskActivityView(props: TaskActivityViewProps) {
  const cloud = useContext(CloudConnectionContext)
  const { state, workspaceTabId } = useWorkbenchPaneContext()
  const scope = JSON.stringify([
    workspaceTabId,
    cloud?.apiBaseUrl ?? '',
    cloud?.user?.id ?? null,
    state.user?.id ?? props.currentUserId ?? LOCAL_USER.id,
    props.currentUserId,
    props.project.project_store,
    props.project.id,
    props.task.id,
    props.project.access_role,
    props.project.workspace_access_role,
  ])
  return <TaskActivityContent key={scope} {...props} />
}
