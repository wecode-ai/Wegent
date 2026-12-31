import { useDialogRequests } from '@/components/common/useDialogRequests'
import { type IssueReplyContextKind } from './issueReplyCopy'

import { issueAssignmentRevision, sameIssueAssignment } from './issueAssignmentReceiptScope'
import { useIssueActivityHistory } from './useIssueActivityHistory'
import { isPublicStandInMessage } from './issueActivityRole'
import { useActivityExecutionBinding } from './useActivityExecutionStatus'
import {
  ReplyDestinationContext,
  useNotificationEntity,
} from '@/features/notifications/NotificationEntityContext'
import { useIssueActivityScroll } from '@wegent/collaboration/issue-detail/useIssueActivityScroll'
import { useTaskActivityState } from './useTaskActivityState'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { useFocusedComment } from './useFocusedComment'
import { useIssueCommentDraft } from './useIssueCommentDraft'
import {
  dispatchTaskCardReply,
  commentAgentMentions,
  cardSessionAddress,
  cardSessionActive as sharedCardSessionActive,
  type TaskReplyCard,
  type TaskCardDispatchResult,
} from '@wegent/collaboration/execution/taskCardReply'
import { useTaskReplyQueue } from '@wegent/collaboration/execution/useTaskReplyQueue'
import { taskReplyQueueStore } from './taskReplyQueue'
import { publishProjectSpaceTaskBindingChanged } from './projectSpaceSelection'
import { issueTaskSummaryForMessage, useIssueMentionCandidates } from '@wegent/collaboration'
import {
  groupIssueActivityThreads,
  groupIssueTimelineThreads,
  issueDiscussionCards,
  issueActivityTimeline,
  indexDiscussionExecutions,
  type IssueHumanRequest,
  collapsedIssueActivity,
  createCollaborationTranslator,
  humanDispatchAssignment,
  type IssueActivityThreadModel,
} from '@wegent/collaboration'

import { canApproveIssueExecution } from '@wegent/collaboration/issue-detail/activityApproval'
import { issueExecutionApprovalCreator } from './issueExecutionApproval'
import { LOCAL_USER } from '@/api/local/localSession'

import { createTaskCommentPreparer } from './prepareTaskComment'
import { useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import type { ProjectChatMention, ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { projectChatAgentWorkspaceBinding } from '@/api/projectChatAgents'

import type {
  Attachment,
  ModelSelectionConfig,
  RuntimeTaskAddress,
  UnifiedModel,
} from '@/types/api'
import { useTranslation } from '@/hooks/useTranslation'

import { findWorkbenchDevice } from '@/lib/workbench-device'
import { type ProjectChatControls, type ProjectWorkControls } from '@/components/chat/ChatInput'

import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { useWorkbenchModels } from '@/features/workbench/useWorkbenchModels'
import { resolveRemoteModelDeviceId } from '@/lib/workbench-device'
import { useScopedComposerAttachments } from '@/features/workbench/useScopedComposerAttachments'
import {
  getRuntimeTaskLifecycleKey,
  useRuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'

import {
  selectActivityRerunModel,
  isCommentOnly,
  refreshTaskAfterComment,
  startTaskAiRun,
} from './taskAiExecution'

import { type CardCommentSendResult } from './CardCommentComposer'

import {
  useNotificationCommentReply,
  useNotificationCommentDispatch,
} from '@/features/notifications/useNotificationCommentReply'
import { useIssueExecutionCancellation } from '@wegent/collaboration/issue-detail/useIssueExecutionCancellation'
import { type ExecutionTaskSummary } from './TaskActivityMessage'

import { boundCardSessionAddress } from './taskActivityHelpers'
import {
  EMPTY_STATUS_HISTORY,
  type TaskActivityViewProps,
  type ActivityExecutionDetail,
  type TaskCardQueuedReply,
} from './taskActivityTypes'
import {
  indexIssueDiscussion,
  projectDiscussionRows,
  type DiscussionMode,
} from '@wegent/collaboration/issue-detail/issueDiscussionIndex'

const EMPTY_ACTIVITY_ENTRIES: ReturnType<typeof issueActivityTimeline> = []
const EMPTY_COMMENT_CARDS: IssueActivityThreadModel<ProjectChatMessage>[] = []
const EMPTY_PROJECT_MEMBERS: NonNullable<TaskActivityViewProps['projectMembers']> = []

function projectThreadMessages(messages: ProjectChatMessage[], taskId: string, cloud: boolean) {
  return messages
    .filter(message => message.taskId === taskId)
    .map(message =>
      cloud && message.traceState !== 'available' && message.runtimeAddress
        ? { ...message, runtimeAddress: null }
        : message
    )
}

function discussionTimelineForCards(cards: IssueActivityThreadModel<ProjectChatMessage>[]) {
  return issueActivityTimeline({
    cards,
    enabled: true,
    statusHistory: [],
    assignmentHistory: [],
  })
}

export function useTaskActivityController({
  commentActions,
  assignmentReceipts,
  commentAssignment,
  client,
  project,
  task,
  currentUserId,
  onCommentPersisted,
  onTaskRead,
  onTaskUpdated,
  projectChatAgentApi,
  localProjects = [],
  selfManagedExecution = false,
  rail = false,
  linear = false,
  deviceNamesById,
  taskBindings = [],
  statusHistory = EMPTY_STATUS_HISTORY,
  projectMembers = EMPTY_PROJECT_MEMBERS,
  issueTimeline = false,
  onOpenTask,
  onOpenRuntimeTask,
  onRefreshExecutionArtifacts,
  members = [],
  agents = [],
  focusedCommentId = null,
  focusedCommentRequestKey = null,
  onStartHumanTaskFromReply,
}: TaskActivityViewProps) {
  const { t, i18n } = useTranslation('common')
  const cloud = useContext(CloudConnectionContext)
  const activityTranslate = createCollaborationTranslator(
    i18n.language.startsWith('zh') ? 'zh-CN' : 'en'
  )
  const mentionCandidates = useIssueMentionCandidates(members, agents, activityTranslate)
  const lifecycleStore = useRuntimeTaskLifecycleStore()
  const {
    services,
    state,
    projectChat,
    workspaceTabId,
    createProjectRuntimeTask,
    cancelRuntimeTask,
    sendRuntimePaneMessage,
  } = useWorkbenchPaneContext()
  const projectLocation = project.project_store === 'local' ? 'local' : 'cloud'
  const commentDraftScope = JSON.stringify([
    'issue-comment',
    workspaceTabId,
    cloud?.apiBaseUrl ?? '',
    cloud?.user?.id ?? null,
    state.user?.id ?? currentUserId ?? LOCAL_USER.id,
    currentUserId ?? null,
    projectLocation,
    project.id,
    task.id,
  ])
  const projectDeliveryApi =
    projectLocation === 'local'
      ? (services.projectSpaceApis?.local ?? services.deliveryApi)
      : (services.projectSpaceApis?.cloud ?? services.deliveryApi)
  const activityHistory = useIssueActivityHistory(
    task,
    statusHistory,
    issueTimeline,
    projectDeliveryApi
  )
  const taskAiServices = useMemo(
    () => ({
      deliveryApi: projectDeliveryApi,
      chatStream: services.chatStream,
    }),
    [projectDeliveryApi, services.chatStream]
  )
  const prepareComment = useMemo(
    () =>
      createTaskCommentPreparer({
        local: projectLocation === 'local',
        importAttachments: projectDeliveryApi
          ? files => projectDeliveryApi.importLoopItemAttachments(task.id, files)
          : undefined,
        uploadLocalAttachmentToCloud: services.attachmentApi?.uploadLocalAttachmentToCloud,
        persistFailedText: t('workbench.task_activity_attachment_persist_failed'),
      }),
    [
      task.id,
      projectLocation,
      projectDeliveryApi,
      services.attachmentApi?.uploadLocalAttachmentToCloud,
      t,
    ]
  )
  const taskPageProject = useMemo(() => {
    const deviceId = task.ai_state?.runtime_device_id
    const runtimeTaskId = task.ai_state?.runtime_task_id
    if (!deviceId || !runtimeTaskId || !state.runtimeWork) return null
    for (const projectWork of state.runtimeWork.projects) {
      for (const workspace of projectWork.deviceWorkspaces) {
        if (
          workspace.deviceId === deviceId &&
          workspace.projectId != null &&
          workspace.tasks.some(item => item.taskId === runtimeTaskId)
        ) {
          return localProjects.find(project => project.id === workspace.projectId) ?? null
        }
      }
    }
    return null
  }, [
    localProjects,
    state.runtimeWork,
    task.ai_state?.runtime_device_id,
    task.ai_state?.runtime_task_id,
  ])
  const [executionDetail, setExecutionDetail] = useState<ActivityExecutionDetail | null>(null)
  const notificationEntity = useNotificationEntity()
  const activityInput = useMemo(
    () => ({
      task,
      lifecycleTrace: { issueTimeline, linear },
      bindings: taskBindings,
      notification: notificationEntity,
      devices: state.devices,
      store: project.project_store,
      onTaskRead,
      onTaskUpdated,
      onRefreshExecutionArtifacts,
      t,
    }),
    [
      task,
      issueTimeline,
      linear,
      taskBindings,
      notificationEntity,
      state.devices,
      project.project_store,
      onTaskRead,
      onTaskUpdated,
      onRefreshExecutionArtifacts,
      t,
    ]
  )
  const { source: activity, snapshot: activitySnapshot } = useTaskActivityState(
    JSON.stringify([
      commentDraftScope,
      currentUserId,
      project.access_role,
      project.workspace_access_role,
    ]),
    client,
    projectDeliveryApi,
    projectChatAgentApi ?? services.projectChatAgentApi,
    project.id,
    task.id,
    activityInput
  )
  const {
    messages,
    discussionStructureMessages,
    projectChatAgents,
    chatCurrentUserId,
    loading,
    sending,
    error: activityError,
    badgeRefreshError,
    refreshError,
    readError,
  } = activitySnapshot
  const error = activityError ?? refreshError ?? badgeRefreshError
  const reportError = activity.reportError
  const updateActivityTask = activity.taskUpdated
  const assignedAgent = useMemo(
    () =>
      projectChatAgents.find(
        agent => agent.id === task.assignee_agent_id && agent.status === 'active'
      ),
    [projectChatAgents, task.assignee_agent_id]
  )
  const assignedAgentModelSelection = useMemo<ModelSelectionConfig | null>(
    () =>
      assignedAgent?.model
        ? {
            modelName: assignedAgent.model,
            modelType: assignedAgent.modelType,
            options: assignedAgent.modelOptions ?? {},
          }
        : null,
    [assignedAgent]
  )
  const [modelSelectionOverridden, setModelSelectionOverridden] = useState(false)
  const commentModelDeviceId = useMemo(
    () =>
      projectLocation === 'local'
        ? resolveRemoteModelDeviceId(state.devices, task.ai_state?.runtime_device_id)
        : null,
    [projectLocation, state.devices, task.ai_state?.runtime_device_id]
  )
  const modelSelection = useWorkbenchModels({
    api: services.modelApi,
    locked: false,
    cloudOnly: projectLocation === 'cloud',
    deviceId: commentModelDeviceId,
    scopeKey: `task-activity-${project.id}`,
    persistSelection: false,
    selectionConfig: assignedAgentModelSelection,
    // Stop following the robot record once this composer has its own model.
    selectionReady: !modelSelectionOverridden,
  })
  const attachmentSelection = useScopedComposerAttachments(projectChat, commentDraftScope)
  const {
    models: availableModels,
    selectedModel,
    selectedModelOptions,
    setSelectedModel,
    setSelectedModelOption,
  } = modelSelection
  const selectCommentModel = useCallback(
    (model: UnifiedModel | null) => {
      setModelSelectionOverridden(true)
      setSelectedModel(model)
    },
    [setSelectedModel]
  )
  const selectCommentModelOption = useCallback(
    (optionId: string, value: string) => {
      setModelSelectionOverridden(true)
      setSelectedModelOption(optionId, value)
    },
    [setSelectedModelOption]
  )
  const commentProjectChat = useMemo<ProjectChatControls>(
    () => ({
      scopeKey: `task-activity-${project.id}`,
      models: availableModels,
      skills: [],
      selectedModel,
      activeModel: null,
      selectedModelOptions,
      isModelSelectionReady: true,
      trialTemplates: [],
      selectedSkills: [],
      attachments: attachmentSelection.attachments,
      uploadingFiles: attachmentSelection.uploadingFiles,
      errors: attachmentSelection.errors,
      isAttachmentReadyToSend: attachmentSelection.isAttachmentReadyToSend,
      isOptionsLocked: false,
      setSelectedModel: selectCommentModel,
      setSelectedModelOption: selectCommentModelOption,
      toggleSkill: () => {},
      handleFileSelect: attachmentSelection.handleFileSelect,
      addExistingAttachment: attachmentSelection.addExistingAttachment,
      removeAttachment: attachmentSelection.removeAttachment,
      dismissAttachmentError: attachmentSelection.dismissAttachmentError,
      resetAttachments: attachmentSelection.resetAttachments,
      listLocalSkills: async () => [],
      listLocalApps: async () => [],
    }),
    [
      attachmentSelection,
      availableModels,
      project.id,
      selectCommentModel,
      selectCommentModelOption,
      selectedModel,
      selectedModelOptions,
    ]
  )
  const separateHistory = linear && issueTimeline
  const cloudProject = projectLocation === 'cloud'
  const sourceMessages = separateHistory ? discussionStructureMessages : messages
  const threadMessages = useMemo(
    () => projectThreadMessages(sourceMessages, task.id, cloudProject),
    [sourceMessages, task.id, cloudProject]
  )
  const { cards: commentCards, executions: executionCards } = useMemo(
    () =>
      separateHistory
        ? issueDiscussionCards(threadMessages, activityTranslate('activity.delegated_by_assistant'))
        : {
            cards: issueTimeline
              ? groupIssueTimelineThreads(threadMessages)
              : groupIssueActivityThreads(threadMessages),
            executions: EMPTY_COMMENT_CARDS,
          },
    [issueTimeline, threadMessages, separateHistory, activityTranslate]
  )
  const {
    text: newCommentDraft,
    setText: setNewCommentDraft,
    replyTarget: selectedReplyTarget,
    setReplyTarget,
    replyFocusRequest,
    beginReply,
  } = useIssueCommentDraft(commentDraftScope)
  const replyCards = useMemo(
    () =>
      separateHistory
        ? [...executionCards, ...commentCards].map(card => card.replyContext ?? card)
        : commentCards,
    [commentCards, separateHistory, executionCards]
  )
  const replyById = useMemo(
    () => new Map(replyCards.map(card => [card.root.messageId, card])),
    [replyCards]
  )
  const replyTarget = selectedReplyTarget
    ? (replyById.get(selectedReplyTarget.root.messageId) ?? selectedReplyTarget)
    : null
  const replyComposerRef = useRef<HTMLDivElement>(null)
  useFocusRequest(replyComposerRef, replyFocusRequest ?? undefined, {
    enabled: Boolean(
      replyFocusRequest &&
      replyFocusRequest.scope === commentDraftScope &&
      replyFocusRequest.rootId === selectedReplyTarget?.root.messageId
    ),
    selector: '[contenteditable="true"], textarea',
  })
  const humanUserIds =
    projectLocation === 'local'
      ? [currentUserId, chatCurrentUserId].filter((id): id is string | number => id != null)
      : (chatCurrentUserId ?? currentUserId)
  const currentHumanDispatch = humanDispatchAssignment(threadMessages, humanUserIds)
  function humanDispatchForCard(card: TaskReplyCard) {
    if (!currentHumanDispatch) return null
    const assignment = humanDispatchAssignment([card.root, ...card.replies], humanUserIds)
    return assignment?.humanAssignmentId === currentHumanDispatch.humanAssignmentId
      ? assignment
      : null
  }
  function hasReplyExecution(message: ProjectChatMessage) {
    return (
      message.sender.type === 'agent' &&
      message.metadata.externalInvocation !== true &&
      (message.metadata.execution_dispatch !== 'comment_only' ||
        message.metadata.collaboration_turn_start === true)
    )
  }
  function cardReplyLabel(card: TaskReplyCard, isHumanDispatch: boolean) {
    if (isHumanDispatch) return t('workbench.task_activity_reply_start_new_task')
    return t(
      hasReplyExecution(card.root) || card.replies.some(hasReplyExecution)
        ? 'workbench.task_activity_reply_action'
        : 'workbench.task_activity_reply_discussion'
    )
  }
  const replyHumanDispatch =
    replyTarget && onStartHumanTaskFromReply ? humanDispatchForCard(replyTarget) : null
  const replySessionAddress =
    replyTarget && !replyHumanDispatch ? boundCardSessionAddress(replyTarget, taskBindings) : null
  const replyContextKind: IssueReplyContextKind = replyHumanDispatch
    ? 'human'
    : replyTarget && isPublicStandInMessage(replyTarget.root)
      ? 'stand-in'
      : replySessionAddress
        ? 'execution'
        : 'discussion'
  const assignedAgentProjectId = useMemo(() => {
    if (!assignedAgent) return null
    const binding = projectChatAgentWorkspaceBinding(assignedAgent)
    if (binding.status !== 'ready' || binding.type !== 'backend_project') return null
    if (!localProjects.some(project => project.id === binding.projectId)) return null
    return binding.projectId
  }, [assignedAgent, localProjects])
  const [commentProjectChoice, setCommentProjectChoice] = useState<number | '' | null>(null)
  const selectedCommentProjectId =
    commentProjectChoice ?? taskPageProject?.id ?? assignedAgentProjectId ?? ''
  const activityLoaded = !client || activitySnapshot.loadedVersion === task.version
  const cancellation = useIssueExecutionCancellation(
    String(task.id),
    cancelRuntimeTask,
    t('workbench.task_activity_stop_failed')
  )
  const cancellingMessageId = cancellation.stoppingMessageId
  const [expandedActivityScope, setExpandedActivityScope] = useState<string | null>(null)
  const activityScope = `${project.project_store}:${project.id}:${task.id}`
  const executionBinding = useActivityExecutionBinding(messages, executionDetail?.messageId)
  const compact = rail || linear
  const visibleContentRevision = task.content_revision ?? task.version
  const { latestThreadSequence, threadMessageById } = useMemo(() => {
    const threadMessageById = new Map<string, ProjectChatMessage>()
    let latest = 0
    for (const message of threadMessages) {
      threadMessageById.set(message.messageId, message)
      if (Number.isFinite(message.sequenceNumber) && message.sequenceNumber > latest) {
        latest = message.sequenceNumber
      }
    }
    return { latestThreadSequence: latest, threadMessageById }
  }, [threadMessages])
  const [ackedReadByScope, setAckedReadByScope] = useState<
    Record<string, { sequence: number; revision: number; consumedAll: boolean }>
  >({})
  const [explicitReadByScope, setExplicitReadByScope] = useState<Record<string, number>>({})
  const [markingDiscussionReadScope, setMarkingDiscussionReadScope] = useState<string | null>(null)
  const markingDiscussionRead = markingDiscussionReadScope === activityScope
  const markActivityRead = useCallback(
    async (sequence: number) => {
      const scope = activityScope
      const revision = visibleContentRevision
      const consumedAll = latestThreadSequence > 0 && sequence >= latestThreadSequence
      await activity.markRead(sequence, revision)
      setAckedReadByScope(current => {
        const existing = current[scope]
        const nextSeq = Math.max(existing?.sequence ?? 0, sequence)
        const nextRev = Math.max(existing?.revision ?? -1, revision)
        const nextConsumed = Boolean(existing?.consumedAll) || consumedAll
        if (
          existing &&
          existing.sequence === nextSeq &&
          existing.revision === nextRev &&
          existing.consumedAll === nextConsumed
        ) {
          return current
        }
        return {
          ...current,
          [scope]: { sequence: nextSeq, revision: nextRev, consumedAll: nextConsumed },
        }
      })
    },
    [activity, activityScope, latestThreadSequence, visibleContentRevision]
  )
  const ownsNotification =
    notificationEntity?.projectId === project.id &&
    notificationEntity?.issueId === task.id &&
    notificationEntity?.store === project.project_store
  const replyDestination = useContext(ReplyDestinationContext)
  const openDiscussion =
    ownsNotification && replyDestination?.showPrivateReply ? replyDestination.toggle : null
  const filterScope = ownsNotification ? (notificationEntity?.id ?? null) : focusedCommentRequestKey
  const [filters, setFilters] = useState<{
    scope: typeof filterScope
    mode: DiscussionMode
    author: string
  }>({ scope: filterScope, mode: 'all', author: '' })
  const discussionFilter = filters.scope === filterScope ? filters.mode : 'all'
  const discussionAuthor = filters.scope === filterScope ? filters.author : ''
  const setDiscussionFilter = (mode: typeof filters.mode) =>
    setFilters({ scope: filterScope, mode, author: discussionAuthor })
  const setDiscussionAuthor = (author: string) =>
    setFilters({ scope: filterScope, mode: discussionFilter, author })
  const [openedReadState, setOpenedReadState] = useState(() => ({
    scope: activityScope,
    sequence: task.activity_read_sequence ?? (task.is_unread ? 0 : Infinity),
  }))
  if (openedReadState.scope !== activityScope) {
    setOpenedReadState({
      scope: activityScope,
      sequence: task.activity_read_sequence ?? (task.is_unread ? 0 : Infinity),
    })
  }
  const localAckedReadSequence = ackedReadByScope[activityScope]?.sequence ?? 0
  const localConsumedAll = ackedReadByScope[activityScope]?.consumedAll ?? false
  const explicitReadSequence = explicitReadByScope[activityScope] ?? 0
  const currentServerReadSequence = Math.max(
    task.activity_read_sequence ?? 0,
    localAckedReadSequence
  )
  const fullyConsumedByScroll =
    localConsumedAll || (latestThreadSequence > 0 && localAckedReadSequence >= latestThreadSequence)
  // Latch scroll-consumed progress into the session baseline so a newly arriving
  // comment only marks itself unread instead of reverting already-read comments.
  if (
    fullyConsumedByScroll &&
    openedReadState.scope === activityScope &&
    localAckedReadSequence > openedReadState.sequence
  ) {
    setOpenedReadState({
      scope: activityScope,
      sequence: localAckedReadSequence,
    })
  }
  const effectiveReadSequence = Math.max(
    openedReadState.sequence,
    explicitReadSequence,
    fullyConsumedByScroll ? localAckedReadSequence : 0
  )
  const [unreadReveal, setUnreadReveal] = useState<{
    id: string
    revision: number
    contextKey: string
  } | null>(null)
  const [unreadJumpPendingScope, setUnreadJumpPendingScope] = useState<string | null>(null)
  const unreadJumpPending = unreadJumpPendingScope === activityScope
  const completeUnreadJump = useCallback(() => {
    setUnreadJumpPendingScope(current => (current === activityScope ? null : current))
  }, [activityScope])
  const scrollMessages = useMemo(
    () => (separateHistory ? replyCards.map(card => card.root) : threadMessages),
    [separateHistory, replyCards, threadMessages]
  )
  const { listRef, followCard, scrollToLatestActivity, revealCardBottom, checkVisibleRead } =
    useIssueActivityScroll({
      messages: scrollMessages,
      loading: loading || !activityLoaded,
      issueId: issueTimeline ? task.id : undefined,
      readSequence: currentServerReadSequence,
      unread: Boolean(task.is_unread),
      // Inbox notifications can arrive after the Issue content was already read.
      // A visible visit must still acknowledge them through the shared read API.
      unreadRevision: visibleContentRevision,
      readRequestKey: focusedCommentRequestKey,
      visibilityRevision: `${expandedActivityScope ?? ''}:${unreadReveal?.revision ?? ''}:${unreadJumpPending ? 'jumping' : 'idle'}`,
      onReadSequence:
        issueTimeline &&
        projectDeliveryApi &&
        discussionFilter === 'all' &&
        !discussionAuthor &&
        !unreadJumpPending
          ? markActivityRead
          : undefined,
      cardTestIdPrefix: 'cloud-task-activity-card-',
    })
  const notificationFocus = activitySnapshot.notificationFocus
  const notificationCommentId = ownsNotification
    ? notificationFocus?.requestId === notificationEntity.id
      ? notificationFocus.commentId
      : null
    : undefined
  const [questionJump, setQuestionJump] = useState<{
    scope: string
    filterScope: typeof filterScope
    id: string
    revision: number
  } | null>(null)
  const jump =
    questionJump?.scope === activityScope && questionJump.filterScope === filterScope
      ? questionJump
      : null
  const locateQuestion = (
    request: Pick<IssueHumanRequest, 'source_message_id' | 'root_comment_id'>
  ) => {
    const source = request.source_message_id
    const id = source && threadMessageById.has(source) ? source : request.root_comment_id
    setFilters({ scope: filterScope, mode: 'all', author: '' })
    setQuestionJump(previous => ({
      scope: activityScope,
      filterScope,
      id,
      revision: (previous?.revision ?? 0) + 1,
    }))
  }
  const questionRef = useRef<HTMLDivElement>(null)
  const flashedCommentId = useFocusedComment(
    listRef,
    threadMessages,
    jump?.id ?? (notificationCommentId !== undefined ? notificationCommentId : focusedCommentId),
    jump ? 'question-' + jump.revision : filterScope,
    !loading && Boolean(activityLoaded) && !activityHistory.loading,
    ownsNotification && !jump ? questionRef : undefined
  )
  const effectiveCommentProject =
    selectedCommentProjectId !== ''
      ? (localProjects.find(project => project.id === selectedCommentProjectId) ?? null)
      : null
  const commentProjectWork = useMemo<ProjectWorkControls>(
    () => ({
      projects: localProjects,
      devices: state.devices,
      runtimeWork: state.runtimeWork,
      currentProject: effectiveCommentProject,
      currentProjectId: effectiveCommentProject?.id,
      currentStandaloneDeviceId: null,
      selectedDeviceWorkspaceId: null,
      pendingProjectWorkspaceProjectId: null,
      executionMode: 'current_workspace',
      executionModeLocked: true,
      showProjectClearButton: selectedCommentProjectId !== '',
      onSelectProject: projectId => setCommentProjectChoice(projectId ?? ''),
      onSelectStandaloneDevice: () => setCommentProjectChoice(''),
      onSelectProjectWorkspace: projectId => setCommentProjectChoice(projectId),
      onExecutionModeChange: () => {},
    }),
    [
      effectiveCommentProject,
      localProjects,
      selectedCommentProjectId,
      state.devices,
      state.runtimeWork,
    ]
  )
  const activeUserId = currentUserId ?? chatCurrentUserId
  const approvalUserId = projectLocation === 'local' ? LOCAL_USER.id : activeUserId
  const canApproveCurrentRun = canApproveIssueExecution(
    task.can_approve,
    issueExecutionApprovalCreator(task, threadMessages, projectChatAgents),
    approvalUserId
  )
  const notificationReply = useNotificationCommentReply({
    projectId: project.id,
    issueId: task.id,
    store: project.project_store,
    cards: replyCards,
    draftScope: commentDraftScope,
  })
  const notificationComposer = notificationReply?.composing ? notificationReply : null
  const coordinateCommentDispatch = useNotificationCommentDispatch({
    projectId: project.id,
    issueId: task.id,
    store: project.project_store,
  })
  const assignmentAgents = useMemo(
    () =>
      projectLocation === 'local' ? new Map(agents.map(agent => [agent.id, agent])) : undefined,
    [agents, projectLocation]
  )
  const timelineCards = separateHistory ? EMPTY_COMMENT_CARDS : commentCards
  const activityEntries = useMemo(
    () =>
      issueActivityTimeline({
        cards: timelineCards,
        enabled: issueTimeline,
        createdAt: task.created_at,
        ...activityHistory,
        assignmentAgents,
      }),
    [activityHistory, assignmentAgents, timelineCards, issueTimeline, task.created_at]
  )
  const discussionTimeline = useMemo(
    () => (separateHistory ? discussionTimelineForCards(commentCards) : EMPTY_ACTIVITY_ENTRIES),
    [commentCards, separateHistory]
  )
  const executionTimeline = useMemo(
    () => discussionTimelineForCards(executionCards),
    [executionCards]
  )
  const discussionMemberNames = useMemo(
    () => new Map(projectMembers.map(member => [String(member.user_id), member.user_name])),
    [projectMembers]
  )
  const discussionIndex = useMemo(
    () =>
      separateHistory
        ? indexIssueDiscussion(
            discussionTimeline,
            new Set([chatCurrentUserId, currentUserId].filter(id => id != null).map(String)),
            discussionMemberNames,
            activityTranslate('activity.delegated_by_assistant')
          )
        : null,
    [
      discussionTimeline,
      chatCurrentUserId,
      currentUserId,
      discussionMemberNames,
      separateHistory,
      activityTranslate,
    ]
  )
  const discussionGroups = discussionIndex?.groups
  const selectedDiscussion = discussionAuthor
    ? discussionIndex?.byAuthor.get(discussionAuthor)
    : discussionGroups
  const filteredComments = separateHistory
    ? ((discussionFilter === 'unread'
        ? selectedDiscussion?.unreadAt(effectiveReadSequence)
        : selectedDiscussion?.[discussionFilter]) ?? EMPTY_ACTIVITY_ENTRIES)
    : activityEntries
  const withExecutions = useMemo(
    () => indexDiscussionExecutions(discussionTimeline, executionTimeline),
    [discussionTimeline, executionTimeline]
  )
  const isFiltered = discussionFilter !== 'all' || Boolean(discussionAuthor)
  const discussionEntries = useMemo(
    () => withExecutions(filteredComments, isFiltered),
    [filteredComments, withExecutions, isFiltered]
  )
  const firstUnread = discussionGroups?.firstUnread(effectiveReadSequence)
  const discussion = {
    entries: discussionEntries,
    total: discussionGroups?.all.length ?? 0,
    unread: discussionIndex?.unreadMessageCount(effectiveReadSequence) ?? 0,
    mentions: discussionGroups?.mentions.length ?? 0,
    firstUnreadId: firstUnread?.card.root.messageId,
    authors: discussionIndex?.authors,
  }
  const issueHistory = useMemo(
    () => (separateHistory ? [...activityEntries].reverse() : EMPTY_ACTIVITY_ENTRIES),
    [activityEntries, separateHistory]
  )
  const latestAssignment = useMemo(
    () => activityEntries.findLast(activity => activity.kind === 'assignment'),
    [activityEntries]
  )
  const anchorContextKey = [
    activityScope,
    filterScope ?? '',
    notificationCommentId ?? '',
    focusedCommentId ?? '',
    discussionFilter,
    replyTarget?.root.messageId ?? '',
  ].join('|')
  const unreadFilterAnchor =
    discussionFilter === 'unread' ? firstUnread?.card.root.messageId : undefined
  const replyTargetMessageId = replyTarget?.root.messageId
  const activeUnreadRevealId =
    unreadReveal && unreadReveal.contextKey === anchorContextKey ? unreadReveal.id : undefined
  const anchorActivityMessageIds = useMemo(() => {
    const ids: string[] = []
    for (const candidate of [
      jump?.id,
      activeUnreadRevealId,
      notificationCommentId,
      focusedCommentId,
      replyTargetMessageId,
      unreadFilterAnchor,
    ]) {
      if (candidate && !ids.includes(candidate)) ids.push(candidate)
    }
    return ids
  }, [
    jump?.id,
    activeUnreadRevealId,
    unreadFilterAnchor,
    focusedCommentId,
    notificationCommentId,
    replyTargetMessageId,
  ])
  const collapsedActivity = useMemo(
    () =>
      collapsedIssueActivity(
        discussionEntries,
        expandedActivityScope === activityScope,
        anchorActivityMessageIds
      ),
    [discussionEntries, activityScope, expandedActivityScope, anchorActivityMessageIds]
  )
  const revealFirstUnread = () => {
    if (!firstUnread) return
    setUnreadJumpPendingScope(activityScope)
    const id = firstUnread.card.root.messageId
    setUnreadReveal(previous => ({
      id,
      revision: (previous?.revision ?? 0) + 1,
      contextKey: anchorContextKey,
    }))
  }
  const latestDiscussionSequence = Math.max(
    latestThreadSequence,
    discussionIndex?.latestSequence ?? 0
  )
  const canMarkDiscussionRead =
    Boolean(projectDeliveryApi) && !loading && Boolean(activityLoaded) && !markingDiscussionRead
  const markAllDiscussionRead = useCallback(async () => {
    if (!projectDeliveryApi || markingDiscussionRead || loading || !activityLoaded) return
    const scope = activityScope
    const targetSequence = Math.max(currentServerReadSequence, latestDiscussionSequence)
    setMarkingDiscussionReadScope(scope)
    try {
      await markActivityRead(targetSequence)
      setExplicitReadByScope(current => {
        const previous = current[scope] ?? 0
        const next = Math.max(previous, targetSequence)
        return previous === next ? current : { ...current, [scope]: next }
      })
    } catch {
      // activity.markRead already surfaces readError and preserves unread count.
    } finally {
      setMarkingDiscussionReadScope(current => (current === scope ? null : current))
    }
  }, [
    activityLoaded,
    activityScope,
    currentServerReadSequence,
    latestDiscussionSequence,
    loading,
    markActivityRead,
    markingDiscussionRead,
    projectDeliveryApi,
  ])
  const streamPositions = useMemo(() => {
    const positions = new Map<string, number>()
    if (separateHistory)
      discussionStructureMessages.forEach((message, position) => {
        if (message.status === 'streaming') positions.set(message.messageId, position)
      })
    return positions
  }, [discussionStructureMessages, separateHistory])
  const visibleActivity = useMemo(
    () =>
      separateHistory && messages !== discussionStructureMessages
        ? projectDiscussionRows(collapsedActivity, messages, streamPositions)
        : collapsedActivity,
    [collapsedActivity, messages, discussionStructureMessages, streamPositions, separateHistory]
  )
  const currentReceipts = sameIssueAssignment(
    assignmentReceipts,
    task.id,
    task.version,
    task.assignee_user_id,
    issueAssignmentRevision(task)
  )
    ? assignmentReceipts
    : null
  const readReplySessionBusy = useCallback(
    (key: string) => {
      const runtime = lifecycleStore.getSnapshot().tasks.get(key)
      return runtime?.execution.known ? runtime.derived.isBusy : undefined
    },
    [lifecycleStore]
  )
  function cardSessionActive(card: TaskReplyCard) {
    if (onStartHumanTaskFromReply && humanDispatchForCard(card)) return false
    return sharedCardSessionActive(card, address =>
      readReplySessionBusy(getRuntimeTaskLifecycleKey(address))
    )
  }
  const replyQueue = useTaskReplyQueue({
    store: taskReplyQueueStore,
    scope: JSON.stringify([
      'task-activity',
      cloud?.apiBaseUrl ?? '',
      cloud?.user?.id ?? null,
      state.user?.id ?? currentUserId ?? LOCAL_USER.id,
      currentUserId ?? null,
      projectLocation,
      project.id,
      task.id,
    ]),
    cards: replyCards,
    enabled: Boolean(client) && !sending,
    busy: cardSessionActive,
    dispatch: dispatchCardReply,
    sendFailedText: t('workbench.project_chat_send_failed'),
  })
  const replySessionAddresses = useMemo(() => {
    const addresses = new Map<string, RuntimeTaskAddress>()
    for (const card of replyQueue.pendingCards) {
      const address = cardSessionAddress(card)
      if (address) addresses.set(getRuntimeTaskLifecycleKey(address), address)
    }
    return addresses
  }, [replyQueue.pendingCards])
  const subscribeReplySessions = useCallback(
    (notify: () => void) => {
      let notifiedSnapshot: ReturnType<typeof lifecycleStore.getSnapshot> | undefined
      const releases = Array.from(replySessionAddresses, ([key, address]) => {
        let busy = readReplySessionBusy(key)
        return lifecycleStore.subscribeTask(address, () => {
          const next = readReplySessionBusy(key)
          if (busy === next) return
          busy = next
          const snapshot = lifecycleStore.getSnapshot()
          if (notifiedSnapshot === snapshot) return
          notifiedSnapshot = snapshot
          notify()
        })
      })
      return () => releases.forEach(release => release())
    },
    [lifecycleStore, readReplySessionBusy, replySessionAddresses]
  )
  const getReplySessionsSnapshot = useCallback(
    () =>
      Array.from(replySessionAddresses.keys(), key => {
        const busy = readReplySessionBusy(key)
        return busy === undefined ? '?' : busy ? '1' : '0'
      }).join(''),
    [readReplySessionBusy, replySessionAddresses]
  )
  useSyncExternalStore(subscribeReplySessions, getReplySessionsSnapshot, getReplySessionsSnapshot)
  function messageRuntimeAddress(message: ProjectChatMessage): RuntimeTaskAddress | null {
    const address = message.runtimeAddress
    if (projectLocation === 'cloud' && message.traceState !== 'available') return null
    if (!address?.deviceId || !address.taskId) return null
    // The activity owns this address; the workbench list may not include a new run yet.
    return address
  }
  function taskSummaryForMessage(message: ProjectChatMessage): ExecutionTaskSummary | undefined {
    return issueTaskSummaryForMessage(
      message,
      taskBindings,
      task.title,
      projectLocation === 'local' || message.traceState === 'available' ? onOpenTask : undefined,
      message.traceState === 'available' && issueTimeline && project.project_store === 'backend'
        ? onOpenRuntimeTask
        : undefined
    )
  }
  function deviceNameForMessage(message: ProjectChatMessage): string | null {
    const deviceId = message.runtimeAddress?.deviceId
    if (!deviceId) return null
    const mappedName = deviceNamesById?.[deviceId]?.trim()
    if (mappedName) return mappedName
    return findWorkbenchDevice(state.devices, deviceId)?.name.trim() || null
  }
  const acceptTask = activity.acceptTask
  const approveTaskRun = activity.approveTaskRun
  const { prompt: requestText, dialogs: requestDialogs } = useDialogRequests((key, fallback) =>
    String(t(key, { defaultValue: fallback }))
  )
  async function rejectTaskRun() {
    const isCurrent = activity.captureScope()
    const reason = await requestText(t('workbench.task_activity_reject_reason_prompt'))
    if (reason !== null && isCurrent()) await activity.rejectTaskRun(reason.trim() || undefined)
  }

  async function stopRuntimeTask(message: ProjectChatMessage) {
    if (message.runtimeAddress) await cancellation.stop(message.messageId, message.runtimeAddress)
  }
  async function rerunTaskAi() {
    const isCurrent = activity.captureScope()
    if (!client || !assignedAgent || sending) return
    const completeSend = activity.beginSend()
    reportError(null)
    try {
      const rerunModel = selectActivityRerunModel(messages, availableModels)
      await startTaskAiRun({
        client,
        services: taskAiServices,
        runtime: { createProjectRuntimeTask, sendRuntimePaneMessage },
        project,
        task,
        agent: assignedAgent,
        executionProject: null,
        prompt:
          task.automation?.prompt || [task.title, task.description].filter(Boolean).join('\n\n'),
        messages,
        models: availableModels,
        selectedModel: rerunModel,
        selectedModelOptions: {},
        onError: reportError,
        onMessages: incoming => activity.receiveMessages(incoming),
        onTaskUpdated: updated => {
          if (isCurrent()) updateActivityTask(updated)
        },
        startFailedText: t('workbench.project_chat_agent_start_failed'),
      })
    } catch (cause) {
      reportError(
        cause instanceof Error ? cause.message : t('workbench.project_chat_agent_start_failed')
      )
    } finally {
      completeSend()
    }
  }
  async function persistConversationAttachments(attachments: Attachment[]) {
    if (projectLocation !== 'local' || !projectDeliveryApi || attachments.length === 0) return
    try {
      await projectDeliveryApi.importLoopItemAttachments(task.id, attachments)
    } catch (cause) {
      reportError(
        cause instanceof Error
          ? cause.message
          : t('workbench.task_activity_attachment_persist_failed')
      )
    }
  }
  async function dispatchCardReply(
    card: TaskReplyCard,
    reply: TaskCardQueuedReply
  ): Promise<TaskCardDispatchResult> {
    return coordinateCommentDispatch(card.root.messageId, reply, humanRequestId =>
      sendCardReplyNow(card, reply, humanRequestId)
    )
  }
  async function sendCardReplyNow(
    card: TaskReplyCard,
    reply: TaskCardQueuedReply,
    humanRequestId?: string
  ): Promise<TaskCardDispatchResult> {
    const isCurrent = activity.captureScope()
    if (!client)
      return { ok: false, persisted: false, error: t('workbench.project_chat_send_failed') }
    const completeSend = activity.beginSend()
    let persisted = false
    try {
      const prepared = await prepareComment(reply.content, reply.attachments ?? [])
      if (!isCurrent()) return { ok: false, persisted: false }
      const dispatch = humanDispatchForCard(card)
      if (dispatch && onStartHumanTaskFromReply && !humanRequestId) {
        const message = await client.send({
          projectId: project.id,
          taskId: task.id,
          clientMessageId: reply.id,
          text: prepared.text,
          mentions: (reply.mentions ?? []).filter(mention => mention.type === 'user'),
          replyToMessageId: card.root.messageId,
          model: null,
        })
        persisted = true
        onCommentPersisted?.()
        if (!isCurrent()) return { ok: true, persisted: true }
        if (separateHistory) followCard(message.messageId)
        activity.receiveMessages([message])
        void persistConversationAttachments(reply.attachments ?? [])
        await onStartHumanTaskFromReply({
          issueId: String(task.id),
          dispatch,
          replyText: reply.content,
        })
        return { ok: true, persisted: true }
      }
      const result = await dispatchTaskCardReply({
        humanRequestId,
        client,
        services: taskAiServices,
        runtime: { createProjectRuntimeTask, sendRuntimePaneMessage },
        project,
        task,
        agent: assignedAgent,
        selfManagedExecution,
        card,
        sessionAddress: boundCardSessionAddress(card, taskBindings),
        reply: { ...reply, attachments: prepared.attachments },
        prepareComment: async () => prepared.text,
        messages,
        executionProject: null,
        models: availableModels,
        onPersisted: message => {
          onCommentPersisted?.()
          if (!isCurrent()) return
          followCard(separateHistory ? message.messageId : card.root.messageId)
          void persistConversationAttachments(reply.attachments ?? [])
        },
        onMessages: incoming => activity.receiveMessages(incoming),
        onError: error => {
          if (isCurrent()) replyQueue.setError(card.root.messageId, error)
        },
        onTaskUpdated: updated => {
          if (isCurrent()) updateActivityTask(updated)
        },
        onBindingChange: publishProjectSpaceTaskBindingChanged,
        startFailedText: t('workbench.project_chat_agent_start_failed'),
        sendFailedText: t('workbench.project_chat_send_failed'),
      })
      if (!separateHistory && isCurrent() && result.persisted) revealCardBottom(card.root.messageId)
      return result
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : t('workbench.project_chat_send_failed')
      reportError(error)
      return { ok: false, persisted, error }
    } finally {
      completeSend()
    }
  }
  async function sendCardReply(
    card: TaskReplyCard,
    text: string,
    mentions: ProjectChatMention[],
    attachments: Attachment[],
    interactionId?: string
  ): Promise<CardCommentSendResult> {
    if (!client || !text) return { ok: false, error: t('workbench.project_chat_send_failed') }
    return replyQueue.enqueue(card.root.messageId, text, attachments, mentions, interactionId)
  }
  async function sendNewComment(
    text: string,
    mentions: ProjectChatMention[],
    submission?: { commentOnly?: boolean }
  ): Promise<boolean> {
    const isCurrent = activity.captureScope()
    let persisted = false
    const attachments = attachmentSelection.attachments
    if (!client || !text || sending) return false
    if (!attachmentSelection.isAttachmentReadyToSend) {
      reportError(t('workbench.task_activity_attachment_uploading'))
      return false
    }
    const completeSend = activity.beginSend()
    reportError(null)
    try {
      const prepared = await prepareComment(text, attachments)
      if (!isCurrent()) return false
      const executionProject = effectiveCommentProject
      const selectedAgents = mentions.filter(mention => mention.type === 'agent')
      const explicitMentions = selectedAgents.length
        ? selectedAgents
        : commentAgentMentions(text, agents)
      const activeMentions: ProjectChatMention[] = [
        ...(submission?.commentOnly
          ? []
          : explicitMentions.length || projectLocation !== 'local'
            ? explicitMentions
            : assignedAgent
              ? [{ type: 'agent' as const, id: assignedAgent.id, label: assignedAgent.name }]
              : []),
        ...mentions.filter(mention => mention.type === 'user'),
      ]
      const message = await client.send({
        projectId: project.id,
        taskId: task.id,
        clientMessageId: crypto.randomUUID(),
        text: prepared.text,
        mentions: activeMentions,
        replyToMessageId: null,
        model: client.executeTaskComment ? null : (selectedModel?.name ?? null),
        ...(projectLocation === 'local' && executionProject
          ? { localProjectId: executionProject.id }
          : {}),
      })
      persisted = true
      onCommentPersisted?.()
      if (!isCurrent()) return true
      followCard(message.messageId)
      activity.receiveMessages([message])
      setNewCommentDraft('')
      attachmentSelection.resetAttachments()
      scrollToLatestActivity()
      void persistConversationAttachments(attachments)
      if (submission?.commentOnly || isCommentOnly(message)) return true
      if (client.executeTaskComment) {
        const incoming = await client.executeTaskComment({
          projectId: project.id,
          taskId: task.id,
          triggerMessageId: message.messageId,
          attachmentIds: prepared.attachments.map(file => file.id),
        })
        activity.receiveMessages(incoming)
      } else if (assignedAgent && !selfManagedExecution) {
        await startTaskAiRun({
          client,
          services: taskAiServices,
          runtime: { createProjectRuntimeTask, sendRuntimePaneMessage },
          project,
          task,
          agent: assignedAgent,
          executionProject,
          prompt: text,
          trigger: message,
          messages,
          attachments: prepared.attachments,
          models: availableModels,
          selectedModel,
          selectedModelOptions,
          onError: reportError,
          onMessages: incoming => activity.receiveMessages(incoming),
          onTaskUpdated: updated => {
            if (isCurrent()) updateActivityTask(updated)
          },
          startFailedText: t('workbench.project_chat_agent_start_failed'),
        })
      }
      return true
    } catch (cause) {
      reportError(cause instanceof Error ? cause.message : t('workbench.project_chat_send_failed'))
    } finally {
      if (persisted && isCurrent())
        await refreshTaskAfterComment({
          projectId: project.id,
          taskId: task.id,
          getTask: projectDeliveryApi?.getLoopItem,
          onTaskUpdated: updated => {
            if (isCurrent()) updateActivityTask(updated)
          },
        })
      completeSend()
    }
    return persisted
  }
  async function submitTimelineComment(
    text: string,
    mentions: ProjectChatMention[],
    submission?: { commentOnly?: boolean }
  ): Promise<boolean> {
    const isCurrent = activity.captureScope()
    if (!replyTarget) {
      return sendNewComment(text, mentions, submission)
    }
    if (!attachmentSelection.isAttachmentReadyToSend) {
      reportError(t('workbench.task_activity_attachment_uploading'))
      return false
    }
    const result = await sendCardReply(
      replyTarget,
      text,
      mentions,
      attachmentSelection.attachments,
      notificationComposer?.id
    )
    if (!result.ok) {
      reportError(result.error ?? t('workbench.project_chat_send_failed'))
      return false
    }
    if (!isCurrent()) return result.ok
    setReplyTarget(null)
    setNewCommentDraft('')
    attachmentSelection.resetAttachments()
    return true
  }
  return {
    requestDialogs,
    acceptTask,
    activeUserId,
    cancelExternalTask:
      projectLocation === 'cloud' ? services.agentResourceApi?.cancelExternalTask : undefined,
    activity,
    discussion,
    revealFirstUnread,
    unreadJumpPending,
    completeUnreadJump,
    canMarkDiscussionRead,
    markAllDiscussionRead,
    markingDiscussionRead,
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
    openDiscussion,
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
    commentCards,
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
    focusedQuestion: ownsNotification ? { id: notificationEntity.id, ref: questionRef } : undefined,
    revealedCommentId: jump?.id ?? notificationCommentId ?? focusedCommentId,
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
    messages,
    newCommentDraft,
    notificationComposer,
    onOpenRuntimeTask,
    onOpenTask,
    onStartHumanTaskFromReply,
    project,
    projectChat,
    projectDeliveryApi,
    projectLocation,
    projectMembers,
    rail,
    readError,
    rejectTaskRun,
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
    locateQuestion,
    replyById,
    threadMessageById,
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
  }
}
