import type {
  RequestUserInputPayload,
  RequestUserInputResponse,
  RuntimeTranscriptResponse,
} from '@wegent/chat-core/runtime'
import {
  isAsyncRequestUserInputPayload,
  isImplementationPlanRequestUserInput,
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
  isSettledRequestUserInputBlock,
  requestUserInputPayloadKey,
  resolveAsyncRequestUserInputAnswers,
  requestUserInputApprovalDescription,
} from '@wegent/chat-core/runtime-user-input'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import type { TerminalIssueStatus } from '@wegent/collaboration'
import { projectRuntimePaneTranscript } from '@/features/workbench/runtimeTaskLifecycle/projection'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { WorkbenchMessage } from '@/types/workbench'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { TaskSource } from './NotificationTaskSourceContext'
import { parseWeworkScheme, weworkIssueScheme, weworkTaskScheme } from './scheme'
import i18n from '@/i18n'

export const INTERACTION_SOURCES = ['task', 'project', 'stand_in'] as const
export type InteractionSource = (typeof INTERACTION_SOURCES)[number]
const ISSUE_ORIGIN_TYPES = ['board_comment', 'board_task', 'issue_dispatch', 'project_automation']

export function isInteractionSource(value: unknown): value is InteractionSource {
  return INTERACTION_SOURCES.some(source => source === value)
}

export function interactionSource(
  item: {
    source?: InteractionSource
    originalUrl?: string
    project?: RuntimeInteraction['project']
    task?: RuntimeInteraction['task']
  },
  origin: unknown = item.task?.task.runtimeHandle?.origin
): InteractionSource {
  if (item.source) return item.source
  if (
    origin &&
    typeof origin === 'object' &&
    'initiatedBy' in origin &&
    origin.initiatedBy === 'stand_in'
  )
    return 'stand_in'
  if (
    item.project ||
    (origin &&
      typeof origin === 'object' &&
      'type' in origin &&
      ISSUE_ORIGIN_TYPES.includes(String(origin.type))) ||
    item.task?.address.issueExecution ||
    item.task?.address.projectSession ||
    (item.originalUrl && parseWeworkScheme(item.originalUrl)?.kind === 'board')
  )
    return 'project'
  return 'task'
}

export interface RuntimeInteraction {
  sharedRequest?: import('@wegent/collaboration').IssueHumanRequest
  source?: InteractionSource
  id: string
  requestKey: string
  task: RuntimeTaskReminderItem
  payload: RequestUserInputPayload
  question: string
  createdAt: number
  createdAtInferred?: true
  answered: boolean
  running?: boolean
  cached?: boolean
  replyUnavailable?: boolean
  replyLookupFailed?: true
  standInOwner?: { userId: number; roleId: string }
  issueClosure?: { status: TerminalIssueStatus; at: number }
  originalUrl?: string
  sourceMessageIds?: string[]
  project?: {
    projectId: string
    issueId: string
    rootCommentId?: string
    store: 'local' | 'backend'
  }
}

export function interactionId(
  task: Pick<RuntimeTaskReminderItem, 'address'>,
  requestKey: string
): string {
  return JSON.stringify([task.address.deviceId, task.address.taskId, requestKey])
}

export function isInteractionApproval(payload?: RequestUserInputPayload) {
  return Boolean(
    payload?.interactionKind === 'approval' ||
    payload?.interaction_kind === 'approval' ||
    payload?.approvalKind ||
    payload?.approval_kind
  )
}

/** Keep execution approvals, elicitation and tool confirmations on their native surfaces. */
export function isBusinessQuestion(payload: RequestUserInputPayload): boolean {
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

export function hasMultipleQuestions(item?: RuntimeInteraction | null) {
  return (item?.payload.questions?.length ?? 0) > 1
}

/** Text-only channels cannot preserve multiple question IDs. */
export function canReplyWithText(payload: RequestUserInputPayload): boolean {
  return payload.questions?.length === 1 && isBusinessQuestion(payload)
}

export function interactionResponse(
  payload: RequestUserInputPayload,
  answers: RequestUserInputResponse['answers']
): RequestUserInputResponse {
  return {
    requestId: payload.requestId ?? payload.request_id,
    itemId: payload.itemId ?? payload.item_id,
    ...(payload.interactionScope ? { interactionScope: payload.interactionScope } : {}),
    answers,
  }
}

export function interactionAllowsNativeReply(payload: RequestUserInputPayload): boolean {
  return canReplyWithText(payload) && isAsyncRequestUserInputPayload(payload)
}

/** Only the executor's current conversation binding can address a private owner answer. */
function standInOwner(
  origin: RuntimeTranscriptResponse['origin'],
  task: RuntimeTaskReminderItem,
  source: TaskSource
): RuntimeInteraction['standInOwner'] {
  const { services, devices } = source
  const userId = origin?.userId
  const local = services?.localParticipationIdentity
  if (
    origin?.type !== 'issue_dispatch' ||
    origin.initiatedBy !== 'stand_in' ||
    origin.publicConversation !== true ||
    origin.runtimeTaskId !== task.address.taskId ||
    task.address.projectSession ||
    task.address.issueExecution ||
    origin.rootCommentId != null ||
    !origin.cloudProjectId ||
    !origin.loopItemId ||
    typeof origin.standInId !== 'string' ||
    !origin.standInId ||
    typeof userId !== 'number' ||
    (origin.projectStore === 'local'
      ? !local?.viewerUserIds.includes(userId) ||
        (source.userId != null && local.currentUser.id !== source.userId)
      : userId !== source.userId) ||
    typeof origin.deviceId !== 'string' ||
    !origin.deviceId
  )
    return
  if (origin.deviceId !== task.address.deviceId) {
    const device = devices && findWorkbenchDevice(devices, task.address.deviceId)
    if (!devices || !device || findWorkbenchDevice(devices, origin.deviceId) !== device) return
  }
  // The Issue request lookup must be available to distinguish a shared question.
  if (
    origin.projectStore === 'local'
      ? !services?.localIssueHumanRequestsApi
      : origin.projectStore !== 'cloud' || !services?.issueHumanRequestsApi
  )
    return
  return { userId, roleId: origin.standInId }
}

/** The displayed audience and the transport must agree, including after a handoff. */
export function interactionReplyTarget(
  item: RuntimeInteraction
): 'shared' | 'thread' | 'owner' | 'task' | null {
  if (item.replyUnavailable || item.cached || item.answered || !isBusinessQuestion(item.payload))
    return null
  if (item.sharedRequest)
    return item.sharedRequest.can_reply !== false &&
      item.sharedRequest.status === 'pending' &&
      item.sharedRequest.delivery_error !== 'uncertain' &&
      item.sharedRequest.recipient_user_id !== null
      ? 'shared'
      : null
  if (item.task.workspace.available === false) return null
  if (item.project) {
    // Synchronous answers resume the existing turn without changing its audience.
    if (!isAsyncRequestUserInputPayload(item.payload)) return null
    if (item.project.rootCommentId) return 'thread'
    return item.standInOwner && !isImplementationPlanRequestUserInput(item.payload) ? 'owner' : null
  }
  return item.task.address.issueExecution || item.task.address.projectSession ? null : 'task'
}

/** A failed lookup can be retried by delivery, never treated as permission to send. */
export function canRetryOwnerReply(item: RuntimeInteraction) {
  return Boolean(
    item.replyLookupFailed &&
    item.standInOwner &&
    !item.sharedRequest &&
    interactionReplyTarget({ ...item, replyUnavailable: undefined }) === 'owner'
  )
}

export function canReplyToInteraction(item: RuntimeInteraction): boolean {
  return interactionReplyTarget(item) !== null
}

export function interactionOriginalScheme(item: RuntimeInteraction): string {
  if (item.cached && item.originalUrl) return item.originalUrl
  if (isInteractionApproval(item.payload)) return weworkTaskScheme(item.task.address)
  if (item.project) {
    const url = weworkIssueScheme(item.project.projectId, item.project.issueId, item.project.store)
    return item.project.rootCommentId
      ? `${url}/comments/${encodeURIComponent(item.project.rootCommentId)}`
      : url
  }
  const issue = item.task.address.issueExecution ?? item.task.address.projectSession
  return issue
    ? weworkIssueScheme(issue.projectId, issue.issueId)
    : weworkTaskScheme(item.task.address)
}

function scopedInteractionPayload(payload: RequestUserInputPayload, turnId?: string | null) {
  return payload.interactionScope || !turnId || isAsyncRequestUserInputPayload(payload)
    ? payload
    : { ...payload, interactionScope: turnId }
}

/** Read only explicit settlement evidence; missing or partial history proves nothing. */
export function settledRuntimeInteractionKeys(messages: WorkbenchMessage[]): Set<string> {
  const keys = new Set<string>()
  for (const message of resolveAsyncRequestUserInputAnswers(messages)) {
    for (const block of message.blocks ?? []) {
      if (!isRequestUserInputBlock(block) || !isSettledRequestUserInputBlock(block)) continue
      const key = requestUserInputPayloadKey(
        scopedInteractionPayload(block.renderPayload, message.turnId)
      )
      if (key) keys.add(key)
    }
  }
  return keys
}

/** Read every history page: an async question may outlive several later turns. */
export async function readRuntimeInteractions(
  task: RuntimeTaskReminderItem,
  api: NonNullable<WorkbenchServices['runtimeWorkApi']>,
  source: TaskSource
): Promise<RuntimeInteraction[]> {
  const pages: WorkbenchMessage[][] = []
  const sourceMessageIdsByTurn = new Map<string, string[]>()
  const cursors = new Set<string>()
  let beforeCursor: string | undefined
  let transcriptOrigin: RuntimeTranscriptResponse['origin']
  let running: boolean | undefined
  for (;;) {
    const response = await api.getRuntimeTranscript({
      ...task.address,
      limit: 100,
      beforeCursor,
      includeFullContent: true,
      interactionHistoryOnly: true,
    })
    if (!beforeCursor) transcriptOrigin = response.origin
    running ??= response.running
    if (response.historyUnavailable || response.parseError) {
      throw new Error(response.parseError || 'Runtime history is unavailable')
    }
    const transcript = projectRuntimePaneTranscript(response)
    pages.unshift(transcript.messages)
    for (const turn of transcript.turns) {
      if (!turn.id) continue
      sourceMessageIdsByTurn.set(turn.id, [
        ...new Set([
          ...(sourceMessageIdsByTurn.get(turn.id) ?? []),
          ...(turn.clientUserMessageId ? [turn.clientUserMessageId] : []),
          ...turn.items.flatMap(item => (item.type === 'user_message' ? [item.id] : [])),
        ]),
      ])
    }
    if (!response.hasMoreBefore) break
    const cursor = response.beforeCursor
    if (!cursor || cursors.has(cursor)) throw new Error('Incomplete runtime interaction history')
    cursors.add(cursor)
    beforeCursor = cursor
  }
  const messages = resolveAsyncRequestUserInputAnswers(pages.flat())
  const requests = new Map<string, RuntimeInteraction>()
  const origin = transcriptOrigin ?? task.task.runtimeHandle?.origin
  const project =
    origin &&
    typeof origin === 'object' &&
    'type' in origin &&
    ISSUE_ORIGIN_TYPES.includes(String(origin.type)) &&
    'cloudProjectId' in origin &&
    typeof origin.cloudProjectId === 'string' &&
    'loopItemId' in origin &&
    typeof origin.loopItemId === 'string'
      ? {
          projectId: origin.cloudProjectId,
          issueId: origin.loopItemId,
          rootCommentId:
            'rootCommentId' in origin && typeof origin.rootCommentId === 'string'
              ? origin.rootCommentId
              : undefined,
          store:
            'projectStore' in origin && origin.projectStore === 'local'
              ? ('local' as const)
              : ('backend' as const),
        }
      : undefined
  const owner = standInOwner(transcriptOrigin, task, source)
  const requestSource = interactionSource({ task, project }, origin)
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (!isRequestUserInputBlock(block)) continue
      const payload = scopedInteractionPayload(block.renderPayload, message.turnId)
      const answered = isSettledRequestUserInputBlock(block)
      if (!answered && !isPendingRequestUserInputBlock(block)) continue
      const key = requestUserInputPayloadKey(payload)
      if (!key) continue
      const question = payload.questions
        ?.map(q => q.question || q.header)
        .filter(Boolean)
        .join('\n')
      const approval = isInteractionApproval(payload)
        ? requestUserInputApprovalDescription(payload)
        : undefined
      requests.set(key, {
        id: interactionId(task, key),
        requestKey: key,
        task,
        payload,
        question: approval
          ? i18n.t(`chat:${approval.key}`, {
              detail: approval.detail || i18n.t('chat:request_user_input.approval_no_detail'),
            })
          : question || payload.message || payload.reason || task.task.title,
        // A question may arrive well after the assistant began its reply.
        createdAt:
          !block.createdAtInferred && Number.isFinite(block.createdAt)
            ? block.createdAt
            : new Date(message.createdAt ?? task.task.createdAt ?? 0).getTime() || 0,
        createdAtInferred: block.createdAtInferred,
        answered,
        running,
        project,
        standInOwner: owner,
        source: requestSource,
        sourceMessageIds: [
          ...new Set([
            message.id,
            ...(message.turnId ? (sourceMessageIdsByTurn.get(message.turnId) ?? []) : []),
          ]),
        ],
      })
    }
  }
  return [...requests.values()]
}

export const commandApprovalKey = (
  address: RuntimeInteraction['task']['address'],
  project?: RuntimeInteraction['project']
) =>
  JSON.stringify([
    address.deviceId,
    address.taskId,
    project?.store,
    project?.projectId,
    project?.issueId,
  ])
