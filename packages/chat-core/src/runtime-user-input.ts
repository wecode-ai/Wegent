import type {
  RuntimeQuestionReply,
  RequestUserInputResponse,
  RequestUserInputPayload,
  TurnFileChangesSummary,
} from './runtime'
import type {
  WorkbenchMessage,
  WorkbenchProcessingBlock,
  WorkbenchToolBlock as ToolBlock,
} from './workbench-message-reducer'
import { createHistoryProjection, createHistorySelection } from './runtime-history-pages'

type ProcessingBlock = WorkbenchProcessingBlock<TurnFileChangesSummary>

const EMPTY_HIDDEN_REQUEST_USER_INPUT_IDS = new Set<string>()
export const CODEX_IMPLEMENT_PLAN_QUESTION = '执行此计划?'
export const CODEX_IMPLEMENT_PLAN_RESPONSE_LABEL = '是的，执行此计划'
export const ASYNC_REQUEST_USER_INPUT_DELIVERY = 'async'
const IMPLEMENT_PLAN_TEXT_MARKERS = ['实施此计划', '执行此计划']

/** Presentation metadata shared by native approvals and notification summaries. */
export function requestUserInputApprovalDescription(payload: RequestUserInputPayload) {
  const kind = payload.approvalKind ?? payload.approval_kind ?? 'command'
  const detail =
    kind === 'command'
      ? payload.command
      : kind === 'file_change'
        ? (payload.grantRoot ?? payload.grant_root ?? payload.reason)
        : (payload.reason ?? payload.cwd)
  return {
    key:
      kind === 'file_change'
        ? 'request_user_input.approval_file_change'
        : kind === 'permissions'
          ? 'request_user_input.approval_permissions'
          : 'request_user_input.approval_command',
    detail,
  }
}

export function hasImplementationPlanText(text: string | null | undefined): boolean {
  const normalizedText = text?.trim()
  return Boolean(
    normalizedText && IMPLEMENT_PLAN_TEXT_MARKERS.some(marker => normalizedText.includes(marker))
  )
}

export type RequestUserInputBlock = ToolBlock & {
  renderPayload: RequestUserInputPayload
}

export function requestUserInputPayloadKey(
  payload: RequestUserInputPayload | null | undefined
): string | null {
  return requestUserInputIdentityKey(payload)
}

export function requestUserInputResponseKey(response: RequestUserInputResponse): string | null {
  return requestUserInputIdentityKey(response)
}

function requestUserInputIdentityKey(
  identity:
    | Pick<
        RequestUserInputResponse,
        'requestId' | 'request_id' | 'itemId' | 'item_id' | 'interactionScope'
      >
    | null
    | undefined
): string | null {
  const scope = identity?.interactionScope?.trim()
  const scopedKey = (key: string) => (scope ? `interaction:${JSON.stringify([scope, key])}` : key)
  const requestId = identity?.requestId ?? identity?.request_id
  if (requestId !== undefined && requestId !== null && String(requestId).trim()) {
    return scopedKey(`request:${String(requestId)}`)
  }

  const itemId = identity?.itemId ?? identity?.item_id
  if (itemId !== undefined && itemId !== null && String(itemId).trim()) {
    return scopedKey(`item:${String(itemId)}`)
  }

  return null
}

export function requestUserInputResponseText(response: RequestUserInputResponse): string {
  const answers = Object.values(response.answers)
    .flatMap(answer => answer.answers)
    .map(answer => answer.trim())
    .filter(Boolean)
  return answers.length > 0 ? answers.join('\n') : '继续'
}

export function requestUserInputResponseAttachments(response: RequestUserInputResponse) {
  return Object.values(response.answers).flatMap(answer => answer.attachments ?? [])
}

export function isImplementationPlanRequestUserInput(
  payload: RequestUserInputPayload | null | undefined
): boolean {
  const questions = Array.isArray(payload?.questions) ? payload.questions : []
  return questions.some(question => {
    const id = question.id?.trim().toLowerCase()
    const text = question.question?.trim()
    if (id === 'implement') return true
    if (hasImplementationPlanText(text)) return true
    return question.options?.some(option => hasImplementationPlanText(option.label)) ?? false
  })
}

export function isImplementationPlanConfirmationResponse(
  response: RequestUserInputResponse | null | undefined
): boolean {
  const answers = response?.answers
  if (!answers || typeof answers !== 'object') return false

  return Object.values(answers).some(answer => {
    if (!answer || typeof answer !== 'object') return false
    const values = (answer as { answers?: unknown }).answers
    if (!Array.isArray(values)) return false
    return values.some(value => hasImplementationPlanText(String(value)))
  })
}

export function isRequestUserInputBlock(block: ProcessingBlock): block is RequestUserInputBlock {
  if (block.type !== 'tool') return false
  return isRequestUserInputPayload(block.renderPayload)
}

/**
 * Codex's non-blocking `request_user_input_async` question. The tool returns
 * immediately, so the answer arrives as a linked user message instead of a
 * runtime response.
 */
export function isAsyncRequestUserInputPayload(
  payload: RequestUserInputPayload | null | undefined
): boolean {
  return payload?.delivery === ASYNC_REQUEST_USER_INPUT_DELIVERY
}

export interface AsyncRequestUserInputReply {
  question: string
  answer: string
}

/** Keep the original item and question identities even for a grouped form. */
export function asyncQuestionReplies(
  response: RequestUserInputResponse | undefined
): RuntimeQuestionReply[] | undefined {
  if (response?.delivery !== 'async') return undefined
  return Object.entries(response.answers).flatMap(([key, value]) => {
    const target = response.questionTargets?.[key]
    const questionItemId = target?.questionItemId ?? response.itemId ?? response.item_id
    if (!questionItemId) return []
    const scope = target ? target.interactionScope : response.interactionScope
    const answer = value.answers.join('\n').trim()
    if (!answer && !value.attachments?.length) return []
    return [
      {
        questionItemId,
        questionId: target?.questionId ?? key,
        ...(scope ? { interactionScope: scope } : {}),
        answer,
      },
    ]
  })
}

function questionKey(item: string, scope: string | undefined, id: string) {
  return JSON.stringify([item, scope ?? '', id])
}

const visitReplies = createHistorySelection<WorkbenchMessage>(message =>
  Boolean(message.questionReplies?.length)
)
// Some presentation paths rebuild the array while retaining immutable message blocks.
const asyncQuestionBlocks = new WeakMap<NonNullable<WorkbenchMessage['blocks']>, boolean>()
export const visitAsyncQuestionMessages = createHistorySelection<WorkbenchMessage>(message => {
  if (message.role !== 'assistant' || !message.blocks?.length) return false
  const cached = asyncQuestionBlocks.get(message.blocks)
  if (cached !== undefined) return cached
  const found = message.blocks.some(
    block =>
      block.type === 'tool' &&
      isRequestUserInputPayload(block.renderPayload) &&
      isAsyncRequestUserInputPayload(block.renderPayload)
  )
  asyncQuestionBlocks.set(message.blocks, found)
  return found
})

// Keep projected blocks stable while a later turn streams. The same question
// can be revisited with different linked replies after an edit or reload.
const answeredBlocks = new WeakMap<
  ToolBlock,
  { replies: RuntimeQuestionReply[]; block: ToolBlock }
>()
const answeredMessages = new WeakMap<WorkbenchMessage, WorkbenchMessage>()
const applyAnswers = createHistoryProjection<WorkbenchMessage>()

/** Index only explicit replies. Plain messages never acquire an answer by proximity. */
export function projectAsyncQuestionReplies<A, F>(
  messages: WorkbenchMessage<A, F>[],
  resolveAnswers = true
) {
  const replies = new Map<string, AsyncRequestUserInputReply[]>()
  const byQuestion = new Map<
    string,
    { message: AsyncReplyMessage; reply: RuntimeQuestionReply; delivered: boolean }
  >()
  visitReplies(messages, message => {
    if (!message.questionReplies?.length || !isVisibleReply(message)) return
    const delivered = message.status === 'done'
    for (const row of message.questionReplies) {
      if (
        typeof row?.questionItemId !== 'string' ||
        typeof row.questionId !== 'string' ||
        typeof row.answer !== 'string'
      )
        continue
      const key = questionKey(row.questionItemId, row.interactionScope, row.questionId)
      if (!byQuestion.get(key)?.delivered) {
        byQuestion.set(key, { message, reply: row, delivered })
      }
    }
  })
  if (!byQuestion.size) return { messages, replies }
  const resolved = new Map<number, WorkbenchMessage<A, F>>()
  visitAsyncQuestionMessages(messages, (message, index) => {
    if (message.role !== 'assistant' || !message.blocks) return
    let blocks = message.blocks
    message.blocks.forEach((block, blockIndex) => {
      if (block.type !== 'tool' || !isRequestUserInputPayload(block.renderPayload)) return
      const payload = block.renderPayload
      const item = payload.itemId ?? payload.item_id
      if (!item || !isAsyncRequestUserInputPayload(payload)) return
      const answers: RequestUserInputResponse['answers'] = {}
      const matched: RuntimeQuestionReply[] = []
      payload.questions?.forEach((question, position) => {
        const id = question.id?.trim() || `question_${position + 1}`
        const row = byQuestion.get(questionKey(item, payload.interactionScope, id))
        if (
          !row ||
          !asyncReplyCanAnswerTurn(row.message, {
            ...asyncQuestionTurn(message),
            createdAtMs: block.createdAt,
          })
        )
          return
        const rows = replies.get(row.message.id) ?? []
        rows.push({
          question: question.question?.trim() || id,
          answer: row.reply.answer,
        })
        replies.set(row.message.id, rows)
        if (resolveAnswers && row.delivered) {
          matched.push(row.reply)
          answers[id] = { answers: row.reply.answer ? [row.reply.answer] : [] }
        }
      })
      if (!matched.length || hasRequestUserInputResponse(payload)) return
      if (blocks === message.blocks) blocks = blocks.slice()
      const cached = answeredBlocks.get(block)
      if (
        cached &&
        cached.replies.length === matched.length &&
        matched.every((reply, i) => cached.replies[i] === reply)
      ) {
        blocks[blockIndex] = cached.block
        return
      }
      const response = {
        requestId: payload.requestId ?? payload.request_id,
        itemId: item,
        interactionScope: payload.interactionScope,
        answers,
      }
      const answered: ToolBlock = {
        ...block,
        status: 'done',
        renderPayload: { ...payload, response },
      }
      answeredBlocks.set(block, { replies: matched, block: answered })
      blocks[blockIndex] = answered
    })
    if (blocks === message.blocks) return
    const previous = answeredMessages.get(message) as WorkbenchMessage<A, F> | undefined
    const answered =
      previous && blocks.every((block, i) => block === previous.blocks?.[i])
        ? previous
        : { ...message, blocks }
    answeredMessages.set(message, answered)
    resolved.set(index, answered)
  })
  return { messages: applyAnswers(messages, resolved), replies }
}

export function resolveAsyncRequestUserInputAnswers<A, F>(messages: WorkbenchMessage<A, F>[]) {
  return projectAsyncQuestionReplies(messages).messages
}

export function resolveAsyncRequestUserInputReplies<A, F>(messages: WorkbenchMessage<A, F>[]) {
  return projectAsyncQuestionReplies(messages, false).replies
}

// Show the submitted guidance in its final layout while native delivery is pending.
// Only delivered replies may settle the question.
function isVisibleReply(message: WorkbenchMessage & { runtimeGuidance?: boolean | null }): boolean {
  return (
    isDeliveredHumanMessage(message) ||
    (message.status === 'pending' && message.runtimeGuidance === true && isHumanReply(message))
  )
}

type AsyncReplyMessage = Pick<WorkbenchMessage, 'createdAt' | 'id' | 'turnId'> & {
  runtimeClientUserMessageId?: string | null
  runtimeGuidance?: boolean | null
}

interface AsyncQuestionTurn {
  splitBeforeGuidance: boolean
  clientUserMessageId: string | null
  createdAtMs: number | null
  turnId: string | null
}

function asyncQuestionTurn<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges> & {
    runtimeClientUserMessageId?: string | null
    runtimeGuidanceSplitBefore?: boolean | null
  }
): AsyncQuestionTurn {
  return {
    clientUserMessageId: message.runtimeClientUserMessageId?.trim() || null,
    splitBeforeGuidance: message.runtimeGuidanceSplitBefore === true,
    createdAtMs: null,
    turnId: message.turnId?.trim() || null,
  }
}

/** A turn prompt introduces its questions; only later turns or guidance can answer them. */
function asyncReplyCanAnswerTurn(reply: AsyncReplyMessage, question: AsyncQuestionTurn): boolean {
  if (question.clientUserMessageId && reply.id === question.clientUserMessageId) return false
  const replyTurnId = reply.turnId
  if (question.turnId && question.turnId === replyTurnId) {
    if (!reply.runtimeGuidance) return false
    // The transcript split establishes order. Restored guidance can inherit the turn start.
    if (question.splitBeforeGuidance) return true
  }
  const replyTime = Date.parse(reply.createdAt)
  if (question.createdAtMs != null && replyTime < question.createdAtMs) {
    // Restored prompts can inherit a whole-second turn start. Only a distinct
    // following turn in that same second can use transcript order to break the tie.
    return Boolean(
      question.turnId &&
      replyTurnId &&
      question.turnId !== replyTurnId &&
      replyTime === Math.floor(question.createdAtMs / 1_000) * 1_000
    )
  }
  return true
}

const AUTOMATED_USER_MESSAGE_SOURCES = new Set([
  'connection_event',
  'connection_work',
  'stand_in_activity',
  'wework_control',
  'supervisor',
])

export function isAutomatedRuntimeUserSource(source: string | undefined): boolean {
  return AUTOMATED_USER_MESSAGE_SOURCES.has(source ?? '')
}

/** Host-delivered events and activity notices are not human replies to pending prompts. */
export function isAutomatedRuntimeUserMessage(
  message: Pick<WorkbenchMessage, 'role' | 'source'>
): boolean {
  return message.role === 'user' && isAutomatedRuntimeUserSource(message.source?.source)
}

/** A human message ends the pending form, but only explicit links attribute answers. */
export function isDeliveredHumanMessage(message: WorkbenchMessage): boolean {
  return message.status === 'done' && isHumanReply(message)
}

function isHumanReply(message: WorkbenchMessage): boolean {
  return (
    message.role === 'user' &&
    !isAutomatedRuntimeUserMessage(message) &&
    Boolean(message.content.trim())
  )
}

/** Finds the question a runtime answer belongs to so its delivery mode can win. */
export function findRequestUserInputPayload<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[],
  key: string | null
): RequestUserInputPayload | null {
  if (!key) return null
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== 'tool') continue
      const payload = block.renderPayload
      if (!isRequestUserInputPayload(payload)) continue
      if (requestUserInputPayloadKey(payload) === key) return payload
    }
  }
  return null
}

export function isPendingRequestUserInputBlock(
  block: ProcessingBlock,
  hiddenRequestUserInputIds: ReadonlySet<string> = EMPTY_HIDDEN_REQUEST_USER_INPUT_IDS
): block is RequestUserInputBlock {
  if (!isRequestUserInputBlock(block)) return false
  if (block.status === 'error') return false
  if (isSettledRequestUserInputBlock(block)) return false
  return !isHiddenRequestUserInputBlock(block, hiddenRequestUserInputIds)
}

export function isAnsweredRequestUserInputBlock(block: ProcessingBlock): boolean {
  if (!isRequestUserInputBlock(block)) return false
  return hasRequestUserInputResponse(block.renderPayload)
}

export function isSettledRequestUserInputBlock(block: ProcessingBlock): boolean {
  if (!isRequestUserInputBlock(block)) return false
  const status = block.renderPayload.interactionStatus
  const deadline = block.renderPayload.expiresAtUnixMs
  return (
    Boolean(status && status !== 'pending') ||
    hasRequestUserInputResponse(block.renderPayload) ||
    (typeof deadline === 'number' && Number.isFinite(deadline) && deadline <= Date.now())
  )
}

export function isHiddenRequestUserInputBlock(
  block: ProcessingBlock,
  hiddenRequestUserInputIds: ReadonlySet<string>
): boolean {
  if (!isRequestUserInputBlock(block)) return false
  const key = requestUserInputPayloadKey(block.renderPayload)
  return Boolean(key && hiddenRequestUserInputIds.has(key))
}

export function applyRequestUserInputResponseToBlock(
  block: ProcessingBlock,
  response: RequestUserInputResponse
): ProcessingBlock {
  const responseKey = requestUserInputResponseKey(response)
  if (!isMatchingRequestUserInputBlock(block, responseKey)) return block
  return {
    ...block,
    status: 'done',
    renderPayload: {
      ...block.renderPayload,
      response,
    },
  }
}

/** A history refresh must not reopen a question already accepted by the runtime. */
export function preserveRequestUserInputResponse(
  local: ProcessingBlock,
  snapshot: ProcessingBlock
): ProcessingBlock {
  if (!isRequestUserInputBlock(local) || !isRequestUserInputBlock(snapshot)) return snapshot
  if (
    requestUserInputPayloadKey(local.renderPayload) !==
    requestUserInputPayloadKey(snapshot.renderPayload)
  )
    return snapshot
  const response =
    local.renderPayload.response ??
    local.renderPayload.requestUserInputResponse ??
    local.renderPayload.request_user_input_response
  return response ? applyRequestUserInputResponseToBlock(snapshot, response) : snapshot
}

function isRequestUserInputPayload(value: unknown): value is RequestUserInputPayload {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as { kind?: unknown }).kind === 'request_user_input'
  )
}

export function hasRequestUserInputResponse(payload: RequestUserInputPayload): boolean {
  return Boolean(
    payload.response ?? payload.requestUserInputResponse ?? payload.request_user_input_response
  )
}

function isMatchingRequestUserInputBlock(
  block: ProcessingBlock,
  responseKey: string | null
): block is RequestUserInputBlock {
  if (!isRequestUserInputBlock(block) || block.status === 'error') return false
  if (hasRequestUserInputResponse(block.renderPayload)) return false
  if (
    block.renderPayload.interactionStatus === 'cancelled' ||
    block.renderPayload.interactionStatus === 'expired'
  ) {
    return false
  }
  if (!responseKey) return false
  const payloadKey = requestUserInputPayloadKey(block.renderPayload)
  return payloadKey === responseKey
}
