import { LOCAL_USER } from '@/api/local/localSession'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { useIssueCommentDeletion, AvatarMark, IssueCommentChildAction } from '@wegent/collaboration'
import { Bot, Check, Users } from 'lucide-react'
import { useContext, useMemo, type ComponentProps } from 'react'
import { useScrollRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { IssueHistorySection } from './IssueHistorySection'
import { IssueAssignmentReceiptStatus } from './IssueAssignmentReceipts'
import { IssueHumanRequests } from './IssueHumanRequests'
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
    discussion,
    revealFirstUnread,
    unreadJumpPending,
    completeUnreadJump,
    canMarkDiscussionRead,
    markAllDiscussionRead,
    discussionAuthor,
    discussionFilter,
    setDiscussionAuthor,
    setDiscussionFilter,
    issueHistory,
    separateHistory,
    activityScope,
    activityTranslate,
    approveTaskRun,
    assignedAgent,
    beginReply,
    canApproveCurrentRun,
    checkVisibleRead,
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
    error,
    executionBinding,
    executionDetail,
    flashedCommentId,
    revealedCommentId,
    unreadReveal,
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
  } = useTaskActivityController(props)
  const discussionAuthorLabel = activityTranslate('activity.issue_discussion_author')
  const discussionAuthorAllLabel = activityTranslate('activity.issue_discussion_author_all')
  const selectedDiscussionAuthorName = discussionAuthor
    ? discussion.authors?.get(discussionAuthor)
    : undefined
  const renderDiscussionAuthorIcon = (authorKey: string, authorName: string) =>
    authorKey.startsWith('agent:') ? (
      <span
        aria-hidden="true"
        className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-text-primary text-background"
      >
        <Bot className="h-3 w-3" />
      </span>
    ) : (
      <AvatarMark name={authorName} size="xs" />
    )
  const showUnreadJump =
    separateHistory &&
    discussionFilter === 'all' &&
    !discussionAuthor &&
    Boolean(discussion.firstUnreadId)
  if (unreadJumpPending && !showUnreadJump) completeUnreadJump()
  useScrollRequest(
    listRef,
    '[data-testid="issue-discussion-unread-divider"]',
    unreadReveal?.revision ?? 0,
    {
      enabled: unreadJumpPending && showUnreadJump,
      block: 'center',
      animationFrame: true,
      onScroll: phase => {
        if (phase === 'after' && unreadJumpPending) completeUnreadJump()
      },
    }
  )
  const pinnedProgressMessageIds = useMemo(() => {
    if (!separateHistory || discussionFilter === 'unread') return undefined
    return new Set(
      [discussion.firstUnreadId, revealedCommentId, replyTarget?.root.messageId].filter(
        (id): id is string => Boolean(id)
      )
    )
  }, [
    discussion.firstUnreadId,
    discussionFilter,
    replyTarget?.root.messageId,
    revealedCommentId,
    separateHistory,
  ])

  const creator =
    task.created_by_user_name ||
    memberNameById(projectMembers, task.created_by_user_id) ||
    t('todo.status_history_system')
  const renderAssignmentDetails: NonNullable<
    ComponentProps<typeof IssueActivityTimelineRows>['renderAssignmentDetails']
  > = activity =>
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

  const memberNames = useMemo(
    () =>
      projectLocation === 'local'
        ? new Map(members.map(member => [String(member.user_id), member.user_name]))
        : undefined,
    [members, projectLocation]
  )
  const projectMentionTargets = useMemo(() => {
    const seen = new Set<string>()
    const targets: Array<{ type: 'user' | 'agent'; id: string; label: string }> = []
    const addTarget = (type: 'user' | 'agent', id: string, rawLabel?: string | null) => {
      const label = rawLabel?.trim()
      if (!label || seen.has(label)) return
      seen.add(label)
      targets.push({ type, id, label })
    }
    for (const member of [...projectMembers, ...members]) {
      addTarget('user', String(member.user_id), member.user_name)
    }
    for (const candidate of mentionCandidates) {
      addTarget(
        candidate.type === 'agent' ? 'agent' : 'user',
        String(candidate.id),
        candidate.title
      )
    }
    return targets
  }, [members, mentionCandidates, projectMembers])
  const { renderDelete, deleteDialog } = useIssueCommentDeletion(
    project,
    chatCurrentUserId ?? currentUserId,
    client?.deleteComment
      ? async id => {
          await activity.deleteComment(id)
          if (replyTarget?.root.messageId === id) setReplyTarget(null)
        }
      : undefined,
    activityTranslate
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
    {
      eventOnly = false,
      isRoot = false,
      reply,
    }: {
      eventOnly?: boolean
      isRoot?: boolean
      reply?: { label: string; active: boolean; onClick: () => void }
    } = {}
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
    const deleteAction = issueTimeline && !isRoot && !eventOnly ? renderDelete(message) : null
    const childAction = actionLayout.showInlineChildAction
      ? renderCommentChildAction(message)
      : null
    return (
      <div key={message.messageId}>
        <ChatMessage
          key={message.messageId}
          message={message}
          memberNames={memberNames}
          mentionTargets={projectMentionTargets}
          executionTurnId={executionBinding.getTurnId(message)}
          flash={message.messageId === flashedCommentId}
          mine={
            message.sender.type === 'user' &&
            String(message.sender.id) === String(chatCurrentUserId ?? currentUserId ?? '')
          }
          compact
          plain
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
        {actionLayout.showInlineActions &&
        (reply || actionLayout.showInlineCopy || childAction || deleteAction) ? (
          <IssueTimelineActions
            rootId={message.messageId}
            reply={reply}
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
            {deleteAction}
          </IssueTimelineActions>
        ) : null}
      </div>
    )
  }
  return (
    <>
      <IssueChangeRequestBadges api={services.deviceApi} badges={task.badges ?? []} />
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
      {deleteDialog}
      <IssueActivityFeed
        mode={linear ? 'linear' : rail ? 'rail' : 'document'}
        testId={`cloud-task-activity-${task.id}`}
        listTestId="cloud-task-activity-list"
        listRef={listRef}
        translate={activityTranslate}
        count={issueTimeline ? discussion.entries.length : threadMessages.length}
        discussionTotal={discussion.total}
        discussionUnread={discussion.unread}
        onMarkDiscussionRead={
          separateHistory && projectDeliveryApi && discussion.unread > 0
            ? () => void markAllDiscussionRead()
            : undefined
        }
        markingDiscussionRead={!canMarkDiscussionRead}
        discussion={separateHistory}
        showWhenEmpty={Boolean(
          task.execution_state || task.ai_state?.status || task.status === 'in_review'
        )}
        history={
          separateHistory
            ? readRef => (
                <IssueHistorySection
                  entries={issueHistory}
                  readRef={readRef}
                  creator={creator}
                  memberName={userId => memberNameById(projectMembers, userId)}
                  renderAssignmentDetails={renderAssignmentDetails}
                  translate={activityTranslate}
                />
              )
            : undefined
        }
        loading={loading}
        error={cancellation.error ?? readError}
        emptyDescription={
          assignedAgent
            ? activityTranslate('activity.task_activity_empty_with_ai', undefined, {
                name: assignedAgent.name,
              })
            : activityTranslate('activity.task_activity_empty_without_ai')
        }
        tools={
          <div className="flex items-center gap-2">
            {separateHistory && discussion.total > 0 ? (
              <div className="desktop-issue-discussion-filters">
                <SelectRoot
                  value={discussionAuthor}
                  onValueChange={author => {
                    if (author !== null) setDiscussionAuthor(author)
                  }}
                >
                  <SelectTrigger
                    appearance="plain"
                    density="dense"
                    className={cn(
                      'max-w-36 rounded-md px-1.5 text-xs transition-colors hover:bg-muted',
                      selectedDiscussionAuthorName
                        ? 'bg-muted/70 font-medium text-text-primary'
                        : 'text-text-secondary hover:text-text-primary'
                    )}
                    aria-label={discussionAuthorLabel}
                    data-testid="issue-discussion-author"
                  >
                    <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 truncate">
                      {selectedDiscussionAuthorName
                        ? renderDiscussionAuthorIcon(discussionAuthor, selectedDiscussionAuthorName)
                        : null}
                      <span className="min-w-0 truncate">
                        {selectedDiscussionAuthorName ?? discussionAuthorLabel}
                      </span>
                    </span>
                  </SelectTrigger>
                  <SelectContent align="end" className="w-52 p-1">
                    {() => (
                      <>
                        <SelectItem value="" className="px-2 py-1 text-xs md:min-h-8">
                          <span className="inline-flex min-w-0 max-w-full items-center gap-2">
                            <Users
                              aria-hidden="true"
                              className="h-4 w-4 shrink-0 text-text-secondary"
                            />
                            <span className="truncate">{discussionAuthorAllLabel}</span>
                          </span>
                        </SelectItem>
                        {discussion.authors && discussion.authors.size > 0 ? (
                          <div role="separator" className="my-1 border-t border-border/60" />
                        ) : null}
                        {[...(discussion.authors ?? [])].map(([key, label]) => (
                          <SelectItem
                            key={key}
                            value={key}
                            className="px-2 py-1 text-xs md:min-h-8"
                          >
                            <span className="inline-flex min-w-0 max-w-full items-center gap-2">
                              {renderDiscussionAuthorIcon(key, label)}
                              <span className="truncate">{label}</span>
                            </span>
                          </SelectItem>
                        ))}
                      </>
                    )}
                  </SelectContent>
                </SelectRoot>
                <SegmentedControl
                  className="desktop-issue-discussion-segments"
                  label={activityTranslate('activity.issue_discussion')}
                  value={discussionFilter}
                  onChange={setDiscussionFilter}
                  options={[
                    {
                      value: 'all',
                      label: activityTranslate('activity.issue_discussion_all'),
                      testId: 'issue-discussion-all',
                    },
                    {
                      value: 'mentions',
                      label:
                        activityTranslate('activity.issue_discussion_mentions') +
                        (discussion.mentions ? ' ' + discussion.mentions : ''),
                      testId: 'issue-discussion-mentions',
                    },
                    {
                      value: 'unread',
                      label: activityTranslate('activity.issue_discussion_unread'),
                      testId: 'issue-discussion-unread',
                    },
                  ]}
                />
              </div>
            ) : null}
            <IssueActivityTools
              loadQueue={
                projectLocation === 'cloud' && projectDeliveryApi
                  ? async () =>
                      (
                        await projectDeliveryApi.listLoopItemExecutions(project.id, {
                          loop_item_id: task.id,
                          status: 'queued',
                        })
                      ).items
                  : undefined
              }
              task={task}
              assignedAgent={assignedAgent}
              canApprove={canApproveCurrentRun}
              approvalTarget={props.approvalTarget}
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
        beforeComposer={
          showUnreadJump ? (
            <div className="desktop-issue-unread-pill">
              <ControlButton
                variant="unstyled"
                type="button"
                className="desktop-issue-unread-jump"
                data-testid="issue-discussion-jump-unread"
                onClick={revealFirstUnread}
              >
                {activityTranslate('activity.issue_discussion_new_count', undefined, {
                  count: discussion.unread,
                })}
              </ControlButton>
              {projectDeliveryApi ? (
                <>
                  <span aria-hidden="true" className="desktop-issue-unread-pill-divider" />
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    className="desktop-issue-unread-mark"
                    data-testid="issue-discussion-pill-mark-read"
                    aria-label={activityTranslate('activity.issue_discussion_mark_read')}
                    disabled={!canMarkDiscussionRead}
                    onClick={() => void markAllDiscussionRead()}
                  >
                    <Check aria-hidden="true" className="h-3.5 w-3.5" />
                  </ControlButton>
                </>
              ) : null}
            </div>
          ) : null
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
            memberName={userId => memberNameById(projectMembers, userId)}
            translate={activityTranslate}
            expandLabel={count => t('personalHome.expandActivity', { count })}
            onExpand={() => setExpandedActivityScope(activityScope)}
            collapseAgentProgress={separateHistory && discussionFilter !== 'unread'}
            pinnedMessageIds={pinnedProgressMessageIds}
            onProgressGroupOpen={checkVisibleRead}
            renderAssignmentDetails={renderAssignmentDetails}
            renderBeforeComment={card =>
              separateHistory &&
              discussionFilter === 'all' &&
              !discussionAuthor &&
              card.root.messageId === discussion.firstUnreadId ? (
                <div
                  data-testid="issue-discussion-unread-divider"
                  className="desktop-issue-unread-divider"
                >
                  {activityTranslate('activity.issue_discussion_new')}
                </div>
              ) : null
            }
            renderComment={(card, at) => {
              const rootId = card.root.messageId
              const role = issueActivityRole(card.root)
              if (
                issueTimeline &&
                role === 'manager' &&
                card.root.metadata.activity_type !== 'manager_status_comment' &&
                typeof card.root.metadata.public_execution_reply !== 'string'
              ) {
                const address = messageRuntimeAddress(card.root)
                const binding = address
                  ? taskBindings.find(
                      item => item.device_id === address.deviceId && item.task_id === address.taskId
                    )
                  : undefined
                const canReply = humanDispatchForCard(card) && onStartHumanTaskFromReply
                return (
                  <div
                    key={rootId}
                    data-testid={`cloud-task-activity-card-${rootId}`}
                    data-activity-at={at}
                  >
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
                      {card.replies.map(reply =>
                        renderActivityMessage(reply, {
                          reply: canReply
                            ? {
                                label: cardReplyLabel(card),
                                active: replyTarget?.root.messageId === rootId,
                                onClick: () => beginReply(card),
                              }
                            : undefined,
                        })
                      )}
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
                      {renderDelete(card.root)}
                    </IssueTimelineActions>
                  </div>
                )
              }
              const executions = [card.root, ...card.replies].filter(
                message => message.sender.type === 'agent'
              )
              const rootCopyMarkdown = issueMessageMarkdownForCopy(card.root)
              const visibleReplyCount = (card.displayReplies ?? card.replies).length
              const rootActionsNode = issueTimeline ? (
                <IssueTimelineActions
                  rootId={rootId}
                  reply={{
                    label: cardReplyLabel(card),
                    active: replyTarget?.root.messageId === rootId,
                    onClick: () => beginReply(card),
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
                  {renderDelete(card.root)}
                </IssueTimelineActions>
              ) : null
              return (
                <IssueActivityThread
                  key={rootId}
                  thread={card}
                  cardAttributes={{ 'data-activity-at': at }}
                  renderMessage={(message, isRoot) =>
                    renderActivityMessage(message, {
                      isRoot,
                      reply:
                        !isRoot && issueTimeline
                          ? {
                              label: cardReplyLabel(card),
                              active: replyTarget?.root.messageId === rootId,
                              onClick: () => beginReply(card),
                            }
                          : undefined,
                    })
                  }
                  rootActions={rootActionsNode}
                  variant={issueTimeline ? 'timeline' : 'card'}
                  replyDisclosure={
                    separateHistory && visibleReplyCount > 2
                      ? {
                          label: activityTranslate('activity.issue_discussion_replies', undefined, {
                            count: visibleReplyCount,
                          }),
                          onOpen: checkVisibleRead,
                          revealRevision:
                            unreadReveal?.id === rootId ? unreadReveal.revision : undefined,
                          reveal:
                            replyTarget?.root.messageId === rootId ||
                            (Boolean(revealedCommentId) &&
                              card.replies.some(reply => reply.messageId === revealedCommentId)),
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
                      {issueTimeline ? null : (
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
                  mentionTargets={projectMentionTargets}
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
