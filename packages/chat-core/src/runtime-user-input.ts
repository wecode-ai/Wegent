import type {
  RequestUserInputResponse,
  RequestUserInputPayload,
  TurnFileChangesSummary,
} from './runtime'
import type {
  WorkbenchMessage,
  WorkbenchProcessingBlock,
  WorkbenchToolBlock as ToolBlock,
} from './workbench-message-reducer'
import { copyHistory, lastHistoryIndex } from './runtime-history-pages'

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
 * immediately, so the answer arrives as the next user message instead of a
 * runtime response.
 */
export function isAsyncRequestUserInputPayload(
  payload: RequestUserInputPayload | null | undefined
): boolean {
  return payload?.delivery === ASYNC_REQUEST_USER_INPUT_DELIVERY
}

/**
 * Async questions are answered by the next user message, so their response is
 * derived from the conversation rather than from a runtime answer. Without this,
 * a question the user answered in the composer re-opens as a stale prompt.
 */
export function resolveAsyncRequestUserInputAnswers<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[]
): WorkbenchMessage<TAttachment, TFileChanges>[] {
  const replyEnd = deliveredReplyEnd(messages)
  if (!hasQuestionBeforeReply(messages, replyEnd)) return messages
  const rowsByReply = collectAsyncRequestUserInputReplies(messages, replyEnd)
  const replyByIndex = asyncReplyByMessageIndex(messages)
  const offsetByReply = new Map<string, number>()
  let changed = false
  const resolved = messages.map((message, index) => {
    const reply = replyByIndex[index]
    if (!reply) return message
    const rows = rowsByReply.get(reply.id)
    const blocks = message.blocks?.map(block => {
      if (
        block.type !== 'tool' ||
        !isRequestUserInputPayload(block.renderPayload) ||
        !isAsyncRequestUserInputPayload(block.renderPayload) ||
        hasRequestUserInputResponse(block.renderPayload)
      ) {
        return block
      }
      if (
        !asyncReplyCanAnswerTurn(reply, {
          ...asyncQuestionTurn(message),
          createdAtMs: block.createdAt,
        })
      )
        return block
      if (!rows) return resolveAsyncBlock<TFileChanges>(block, [])
      const offset = offsetByReply.get(reply.id) ?? 0
      const count = block.renderPayload.questions?.length ?? 0
      if (rows.length < offset + count) return block
      offsetByReply.set(reply.id, offset + count)
      return resolveAsyncBlock<TFileChanges>(block, rows.slice(offset, offset + count))
    })
    if (!blocks || blocks.every((block, blockIndex) => block === message.blocks![blockIndex])) {
      return message
    }
    changed = true
    return { ...message, blocks }
  })
  return changed ? resolved : messages
}

function hasQuestionBeforeReply<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[],
  end: number
): boolean {
  if (end < 2) return false
  const reply = end - 1
  const first = messages.findIndex((message, index) =>
    index === reply || hasAsyncRequestUserInput(message)
  )
  return first >= 0 && first < reply
}

function hasAsyncRequestUserInput<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>
): boolean {
  return Boolean(
    message.blocks?.some(block => {
      if (block.type !== 'tool') return false
      const payload = block.renderPayload
      return isRequestUserInputPayload(payload) && isAsyncRequestUserInputPayload(payload)
    })
  )
}

export interface AsyncRequestUserInputReply {
  question: string
  answer: string
}

/**
 * What each non-blocking answer said, keyed by the reply message id.
 *
 * An async question is answered by the next user message (that delivery is what
 * keeps the model moving), so the transcript recovers the question/answer pairs
 * from the conversation instead of from a runtime response. That stays true once
 * the question has been answered: sending it only echoes the answer back onto the
 * block, so the next user message is still the source of truth. A reply that
 * cannot be attributed to its questions is left out, and the message renders as
 * typed.
 */
export function resolveAsyncRequestUserInputReplies<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[]
): Map<string, AsyncRequestUserInputReply[]> {
  const end = lastHistoryIndex(messages, isVisibleReply) + 1
  if (!hasQuestionBeforeReply(messages, end)) return new Map()
  return collectAsyncRequestUserInputReplies(messages, end)
}

// Show the submitted guidance in its final layout while native delivery is pending.
// Only delivered replies may settle the question.
function isVisibleReply(message: WorkbenchMessage & { runtimeGuidance?: boolean | null }): boolean {
  return (
    isDeliveredRequestUserInputReply(message) ||
    (message.status === 'pending' && message.runtimeGuidance === true && isHumanReply(message))
  )
}

// Streaming tool history after the last delivered reply cannot contribute an answer.
function deliveredReplyEnd<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[]
): number {
  return lastHistoryIndex(messages, isDeliveredRequestUserInputReply) + 1
}

function collectAsyncRequestUserInputReplies<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[],
  end: number
): Map<string, AsyncRequestUserInputReply[]> {
  const replies = new Map<string, AsyncRequestUserInputReply[]>()
  let questions: PendingAsyncQuestion[] = []
  let index = 0
  for (const message of messages) {
    if (index++ === end) break
    // Only the final candidate can be optimistic. Earlier pending messages must
    // never take questions away from a delivered reply.
    if (index === end || isDeliveredRequestUserInputReply(message)) {
      if (!questions.length) continue
      const eligible: string[] = []
      const remaining: PendingAsyncQuestion[] = []
      for (const question of questions) {
        if (asyncReplyCanAnswerTurn(message, question)) eligible.push(question.prompt)
        else remaining.push(question)
      }
      questions = remaining
      if (eligible.length > 0) {
        const rows = pairQuestionsWithReply(eligible, message.content)
        if (rows.length > 0) replies.set(message.id, rows)
      }
    } else {
      questions.push(...asyncQuestionPrompts(message))
    }
  }
  return replies
}

interface PendingAsyncQuestion extends AsyncQuestionTurn {
  prompt: string
}

function asyncQuestionPrompts<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>
): PendingAsyncQuestion[] {
  const turn = asyncQuestionTurn(message)
  return (message.blocks ?? []).flatMap(block => {
    if (block.type !== 'tool') return []
    const payload = block.renderPayload
    if (!isRequestUserInputPayload(payload) || !isAsyncRequestUserInputPayload(payload)) {
      return []
    }
    return (payload.questions ?? []).map((question, index) => ({
      prompt:
        question.question?.trim() || question.id?.trim() || `question_${index + 1}`,
      ...turn,
      createdAtMs: Number.isFinite(block.createdAt) ? block.createdAt : null,
    }))
  })
}

/**
 * Answers are composed one per line in question order, so a reply with as many
 * lines as questions maps line to question. A single question answers with its
 * whole reply; anything else is left unattributed.
 */
function pairQuestionsWithReply(questions: string[], reply: string): AsyncRequestUserInputReply[] {
  if (questions.length === 1) {
    const answer = reply.trim()
    return answer ? [{ question: questions[0], answer }] : []
  }
  const lines = reply
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length !== questions.length) return []
  return questions.map((question, index) => ({
    question,
    answer: lines[index],
  }))
}

function resolveAsyncBlock<TFileChanges>(
  block: WorkbenchProcessingBlock<TFileChanges>,
  rows: AsyncRequestUserInputReply[]
): WorkbenchProcessingBlock<TFileChanges> {
  if (block.type !== 'tool') return block
  const payload = block.renderPayload
  if (!isRequestUserInputPayload(payload)) return block
  if (!isAsyncRequestUserInputPayload(payload) || hasRequestUserInputResponse(payload)) {
    return block
  }
  return {
    ...block,
    status: 'done',
    renderPayload: {
      ...payload,
      response: asyncRequestUserInputResponse(payload, rows),
    },
  }
}

function asyncReplyByMessageIndex<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[]
): (WorkbenchMessage<TAttachment, TFileChanges> | null)[] {
  // Reuse the dense result buffer for reverse traversal across page boundaries.
  const replies = copyHistory<WorkbenchMessage<TAttachment, TFileChanges> | null>(messages)
  let reply: WorkbenchMessage<TAttachment, TFileChanges> | null = null
  for (let index = replies.length - 1; index >= 0; index -= 1) {
    const message = replies[index]!
    replies[index] =
      reply && asyncReplyCanAnswerTurn(reply, asyncQuestionTurn(message)) ? reply : null
    if (isDeliveredRequestUserInputReply(message)) reply = message
  }
  return replies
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
])

export function isAutomatedRuntimeUserSource(source: string | undefined): boolean {
  return AUTOMATED_USER_MESSAGE_SOURCES.has(source ?? '')
}

/** Host-delivered events and activity notices are not human replies to pending prompts. */
export function isAutomatedRuntimeUserMessage(
  message: Pick<WorkbenchMessage, 'role' | 'source'>
): boolean {
  return (
    message.role === 'user' &&
    isAutomatedRuntimeUserSource(message.source?.source)
  )
}

/** The user message that answers a preceding question, whenever the composer sent it. */
export function isDeliveredRequestUserInputReply(message: WorkbenchMessage): boolean {
  return message.status === 'done' && isHumanReply(message)
}

function isHumanReply(message: WorkbenchMessage): boolean {
  return (
    message.role === 'user' &&
    !isAutomatedRuntimeUserMessage(message) &&
    Boolean(message.content.trim())
  )
}

/** A single free-form reply answers every question the async card asked. */
function asyncRequestUserInputResponse(
  payload: RequestUserInputPayload,
  rows: AsyncRequestUserInputReply[]
): RequestUserInputResponse {
  return {
    requestId: payload.requestId ?? payload.request_id,
    itemId: payload.itemId ?? payload.item_id,
    interactionScope: payload.interactionScope,
    answers: Object.fromEntries(
      (payload.questions ?? []).map((question, index) => [
        question.id?.trim() || `question_${index + 1}`,
        { answers: rows[index] ? [rows[index].answer] : [] },
      ])
    ),
  }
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
