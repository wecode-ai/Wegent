import { isRuntimeTaskQueued } from '../../../packages/chat-core/src/runtime-sidebar'
import type { RuntimeTranscriptResponse } from '../../../packages/chat-core/src/runtime'
import type { WorkbenchMessage } from '../../../packages/chat-core/src/runtime-conversation'
import {
  isImplementationPlanRequestUserInput,
  isSettledRequestUserInputBlock,
  requestUserInputResponseText,
  resolveAsyncRequestUserInputAnswers,
} from '../../../packages/chat-core/src/runtime-user-input'
import type {
  ConversationItem,
  RequestUserInputPayload,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
} from '@/types/runtime'
import {
  approvalPrompt,
  directApprovalKind,
  isAsyncRequestUserInputPayload,
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
  requestUserInputPayloadKey,
} from './requestUserInput'
import type { PendingEntry } from './pendingWork'

const issueOrigins = new Set([
  'board_comment',
  'board_task',
  'issue_dispatch',
  'project_automation',
])

export function isIssueTaskOrigin(type: unknown) {
  return typeof type === 'string' && issueOrigins.has(type)
}

export function isBusinessQuestion(payload: RequestUserInputPayload) {
  return Boolean(
    !payload.approvalKind &&
    !payload.approval_kind &&
    !payload.mode &&
    !payload.elicitationId &&
    !payload.serverName &&
    (!payload.interactionKind || payload.interactionKind === 'question') &&
    (!payload.interaction_kind || payload.interaction_kind === 'question') &&
    payload.questions?.length &&
    payload.questions.every(({ id }) => id && !id.startsWith('mcp_tool_call_approval_'))
  )
}

export function canQuickReply(payload: RequestUserInputPayload) {
  return (
    payload.questions?.length === 1 && isBusinessQuestion(payload) && !directApprovalKind(payload)
  )
}

function executionRunning(task: RuntimeTaskSummary) {
  if (task.executionState)
    return task.executionState.phase !== 'idle' && task.executionState.phase !== 'queued'
  if (task.optimistic) return false
  return (
    task.goalExecutionStatus === 'running' ||
    task.goalExecutionStatus === 'recovering' ||
    (task.goalStatus === 'active' && isRuntimeTaskQueued(task)) ||
    (task.running === true && task.completedAt == null)
  )
}

export function runningIssueKey(task: RuntimeTaskSummary, running?: boolean) {
  const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (typeof origin?.loopItemId !== 'string' || !(running ?? executionRunning(task))) return
  return JSON.stringify([
    origin.projectStore === 'local' ? 'local' : 'backend',
    String(origin.cloudProjectId),
    origin.loopItemId,
  ])
}

export function pendingRuntimeTask(task: RuntimeTaskSummary) {
  const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
  return (
    task.status !== 'archived' &&
    !(origin?.type === 'stand_in_schedule' && origin.memoryReview === true) &&
    (task.interactionStatus === 'waitingForUserInput' ||
      task.interactionStatus === 'awaitingUserReply')
  )
}

type TranscriptOrigin = RuntimeTranscriptResponse['origin']

/** Only the transcript can confirm the owner. Sidebar metadata only describes the source. */
function ownerOf(
  origin: TranscriptOrigin,
  address: RuntimeTaskAddress,
  sameDevice: (deviceId: string, alias: string) => boolean
): PendingEntry['standInOwner'] {
  if (
    origin?.type !== 'issue_dispatch' ||
    origin.initiatedBy !== 'stand_in' ||
    origin.publicConversation !== true ||
    origin.runtimeTaskId !== address.taskId ||
    address.issueExecution ||
    address.projectSession ||
    origin.rootCommentId != null ||
    !origin.cloudProjectId ||
    !origin.loopItemId ||
    (origin.projectStore !== 'local' && origin.projectStore !== 'cloud') ||
    typeof origin.standInId !== 'string' ||
    !origin.standInId ||
    typeof origin.userId !== 'number' ||
    typeof origin.deviceId !== 'string' ||
    !origin.deviceId ||
    !sameDevice(address.deviceId, origin.deviceId)
  )
    return
  return { userId: origin.userId, roleId: origin.standInId }
}

function requestContext(
  conversation: ConversationItem,
  transcriptOrigin: TranscriptOrigin,
  sameDevice: (deviceId: string, alias: string) => boolean
) {
  const { address } = conversation
  const origin = (transcriptOrigin ?? address.runtimeHandle?.origin) as
    Record<string, unknown> | undefined
  const project = isIssueTaskOrigin(origin?.type)
  const issue: PendingEntry['issue'] =
    project && typeof origin?.cloudProjectId === 'string' && typeof origin.loopItemId === 'string'
      ? {
          projectId: origin.cloudProjectId,
          issueId: origin.loopItemId,
          store: origin.projectStore === 'local' ? 'local' : 'backend',
          rootCommentId:
            typeof origin.rootCommentId === 'string' ? origin.rootCommentId : undefined,
        }
      : undefined
  const source: PendingEntry['source'] =
    origin?.initiatedBy === 'stand_in'
      ? 'stand_in'
      : project || address.issueExecution || address.projectSession
        ? 'project'
        : 'task'
  return {
    source,
    issue,
    standInOwner: ownerOf(transcriptOrigin, address, sameDevice),
    conversation,
  }
}

function replyTarget(
  payload: RequestUserInputPayload,
  context: ReturnType<typeof requestContext>
): PendingEntry['replyTarget'] {
  const { address } = context.conversation
  if (address.issueExecution || address.projectSession) return
  if (!canQuickReply(payload)) {
    // Async Issue questions may only be sent through a verified audience.
    if ((context.issue || context.source === 'project') && isAsyncRequestUserInputPayload(payload))
      return
    return 'native'
  }
  if (context.issue) {
    if (!isAsyncRequestUserInputPayload(payload)) return
    if (context.issue.rootCommentId) return 'thread'
    if (context.standInOwner && !isImplementationPlanRequestUserInput(payload)) return 'owner'
    return
  }
  if (context.source !== 'project') return 'task'
}

export function interactionId(address: RuntimeTaskAddress, requestKey: string) {
  return JSON.stringify([address.deviceId, address.taskId, requestKey])
}

function questionText(payload: RequestUserInputPayload, title: string) {
  if (directApprovalKind(payload) === 'codex' || payload.approvalKind || payload.approval_kind)
    return approvalPrompt(payload)
  return (
    payload.questions
      ?.map(q => q.question || q.header)
      .filter(Boolean)
      .join('\n') ||
    payload.message ||
    payload.reason ||
    title
  )
}

export function runtimeEntries(
  conversation: ConversationItem,
  messages: WorkbenchMessage[],
  origin: TranscriptOrigin,
  sameDevice: (deviceId: string, alias: string) => boolean,
  createdAt?: number | string | null
): PendingEntry[] {
  const context = requestContext(conversation, origin, sameDevice)
  const requests = new Map<string, PendingEntry>()
  for (const message of resolveAsyncRequestUserInputAnswers(messages)) {
    for (const block of message.blocks ?? []) {
      if (!isRequestUserInputBlock(block)) continue
      const settled = isSettledRequestUserInputBlock(block)
      if (!settled && !isPendingRequestUserInputBlock(block)) continue
      const raw = block.renderPayload
      const payload =
        raw.interactionScope || !message.turnId || isAsyncRequestUserInputPayload(raw)
          ? raw
          : { ...raw, interactionScope: message.turnId }
      const key = requestUserInputPayloadKey(payload)
      if (!key) continue
      const timestamp =
        context.source === 'stand_in'
          ? Number.isFinite(block.createdAt)
            ? block.createdAt
            : 0
          : new Date(message.createdAt ?? createdAt ?? 0).getTime() || 0
      const question = questionText(payload, conversation.title)
      const response =
        payload.response ?? payload.requestUserInputResponse ?? payload.request_user_input_response
      const detail = message.content.trim()
      requests.set(key, {
        ...context,
        id: interactionId(conversation.address, key),
        block: { ...block, renderPayload: payload },
        title: conversation.title,
        question,
        timestamp,
        createdAtInferred: block.createdAtInferred,
        detail: detail && detail !== question ? detail : undefined,
        replyTarget: settled ? undefined : replyTarget(payload, context),
        ...(settled ? { answeredAt: payload.settledAtUnixMs ?? timestamp } : {}),
        ...(response?.answers ? { answer: requestUserInputResponseText(response) } : {}),
      })
    }
  }
  return [...requests.values()]
}
