import type {
  RequestUserInputPayload,
  RequestUserInputResponse,
  RequestUserInputQuestion,
} from '@wegent/chat-core/runtime'
import {
  CODEX_IMPLEMENT_PLAN_QUESTION,
  CODEX_IMPLEMENT_PLAN_RESPONSE_LABEL,
  isPendingRequestUserInputBlock,
  isAsyncRequestUserInputPayload,
  requestUserInputPayloadKey,
} from '@/components/chat/requestUserInputMessages'
import type { WorkbenchMessage } from '@/types/workbench'
import { isDeliveredHumanMessage } from '@wegent/chat-core/runtime-user-input'
import { lastHistoryIndex } from '@wegent/chat-core/runtime-conversation-turns'

type QuestionTarget = { payload: RequestUserInputPayload; questionId: string }
type GroupedInput = RequestUserInputPayload & { questionTargets?: Record<string, QuestionTarget> }

/** Preserve ownership when asynchronous requests share a form. */
export function requestUserInputQuestionTarget(
  payload: RequestUserInputPayload,
  questionId: string
): QuestionTarget {
  return (payload as GroupedInput).questionTargets?.[questionId] ?? { payload, questionId }
}

export function pendingRequestUserInputPayload(
  messages: WorkbenchMessage[],
  hiddenRequestUserInputIds?: ReadonlySet<string>
): RequestUserInputPayload | null {
  return groupRequests(pendingRequestUserInputPayloads(messages, hiddenRequestUserInputIds))
}

/** A transcript update need not rebuild the same form or replace its receipt subscriptions. */
export function createPendingQuestionSelector() {
  let previous:
    | { requests: RequestUserInputPayload[]; form: RequestUserInputPayload | null }
    | undefined
  let visible: RequestUserInputPayload[] | undefined
  return (messages: WorkbenchMessage[], hidden?: ReadonlySet<string>) => {
    const { requests, pending } = collectRequests(messages, hidden, previous?.requests, visible)
    if (previous && requests === previous.requests && pending === visible) return previous
    visible = pending
    previous = { requests, form: groupRequests(pending) }
    return previous
  }
}

function groupRequests(asyncPayloads: RequestUserInputPayload[]): RequestUserInputPayload | null {
  if (asyncPayloads.length === 0) return null
  if (asyncPayloads.length === 1) return asyncPayloads[0]

  // Keep the first request's identity and question IDs stable as new requests
  // arrive, so React preserves the answers already being edited. Later calls
  // can reuse question IDs; scope those IDs to their owning request.
  const grouped: GroupedInput = {
    ...asyncPayloads[0],
    questionTargets: Object.fromEntries(
      asyncPayloads.flatMap((payload, index) =>
        (payload.questions ?? []).map((question, questionIndex) => [
          groupedQuestionId(payload, question, index, questionIndex),
          { payload, questionId: question.id?.trim() || `question_${questionIndex + 1}` },
        ])
      )
    ),
    questions: asyncPayloads.flatMap((payload, index) => {
      return (payload.questions ?? []).map((question, questionIndex) => ({
        ...question,
        id: groupedQuestionId(payload, question, index, questionIndex),
      }))
    }),
  }
  return grouped
}

function groupedQuestionId(
  payload: RequestUserInputPayload,
  question: RequestUserInputQuestion,
  requestIndex: number,
  questionIndex: number
): string {
  const questionId = question.id?.trim() || `question_${questionIndex + 1}`
  if (requestIndex === 0) return questionId
  const key = requestUserInputPayloadKey(payload) ?? `anonymous:${requestIndex}`
  return JSON.stringify([key, questionId, questionIndex])
}

/** A grouped form uses synthetic field names. Send their original identities with the answers. */
export function bindQuestionTargets(
  payload: RequestUserInputPayload,
  response: RequestUserInputResponse
): RequestUserInputResponse {
  const targets = (payload as GroupedInput).questionTargets
  if (!targets) return response
  const questionTargets = Object.fromEntries(
    Object.keys(response.answers).flatMap(key => {
      const target = targets[key]
      const questionItemId = target?.payload.itemId ?? target?.payload.item_id
      if (!questionItemId) return []
      return [
        [
          key,
          {
            questionItemId,
            interactionScope: target.payload.interactionScope,
            questionId: target.questionId,
          },
        ],
      ]
    })
  )
  return { ...response, questionTargets }
}

/** Capture each request and its own answers before asynchronous delivery. */
export function pendingRequestUserInputResponses(
  response: RequestUserInputResponse,
  messages: WorkbenchMessage[],
  hiddenRequestUserInputIds?: ReadonlySet<string>
): RequestUserInputResponse[] {
  const payloads = pendingRequestUserInputPayloads(messages, hiddenRequestUserInputIds)
  if (payloads.length <= 1) return [response]
  return payloads.map((payload, requestIndex) => ({
    requestId: payload.requestId ?? payload.request_id,
    itemId: payload.itemId ?? payload.item_id,
    interactionScope: payload.interactionScope,
    answers: Object.fromEntries(
      (payload.questions ?? []).flatMap((question, questionIndex) => {
        const answer =
          response.answers[groupedQuestionId(payload, question, requestIndex, questionIndex)]
        const id = question.id?.trim() || `question_${questionIndex + 1}`
        return answer ? [[id, answer]] : []
      })
    ),
  }))
}

/** The original requests behind the form, also used to dismiss the whole group. */
export function pendingRequestUserInputPayloads(
  messages: WorkbenchMessage[],
  hiddenRequestUserInputIds?: ReadonlySet<string>
): RequestUserInputPayload[] {
  return collectRequests(messages, hiddenRequestUserInputIds).pending
}

// Keep the transcript's subscriptions stable while individual receipts narrow the visible form.
function collectRequests(
  messages: WorkbenchMessage[],
  hiddenRequestUserInputIds?: ReadonlySet<string>,
  priorRequests?: RequestUserInputPayload[],
  priorPending?: RequestUserInputPayload[]
) {
  const asyncPayloads: RequestUserInputPayload[] = []
  let planPayload: RequestUserInputPayload | null = null
  let humanReplySeen = false
  const blocking: RequestUserInputPayload[] = []
  lastHistoryIndex(messages, message => {
    if (isDeliveredHumanMessage(message)) {
      if (message.runtimeGuidance === true) {
        // Steered guidance can answer async questions without settling a still-blocking approval.
        humanReplySeen = true
        return false
      }
      return true
    }

    const blocks = message.blocks
    if (blocks) {
      for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex--) {
        const block = blocks[blockIndex]
        if (!isPendingRequestUserInputBlock(block)) continue
        const payload = block.renderPayload
        if (!isAsyncRequestUserInputPayload(payload)) {
          const key = requestUserInputPayloadKey(payload)
          if (key && hiddenRequestUserInputIds?.has(key)) continue
          blocking.push(payload)
          return true
        }
        if (!humanReplySeen) asyncPayloads.push(payload)
      }
    }

    if (!humanReplySeen) {
      planPayload ??= pendingImplementationPlanPayload(message, hiddenRequestUserInputIds)
    }
    return false
  })
  if (blocking.length) return { requests: blocking, pending: blocking }
  if (!asyncPayloads.length)
    return { requests: asyncPayloads, pending: planPayload ? [planPayload] : asyncPayloads }
  const group = indexQuestions(
    asyncPayloads,
    hiddenRequestUserInputIds,
    priorRequests,
    priorPending
  )
  if (!group.pending.length && planPayload)
    return { requests: group.requests, pending: [planPayload] }
  return group
}

function indexQuestions(
  asyncPayloads: RequestUserInputPayload[],
  hiddenRequestUserInputIds?: ReadonlySet<string>,
  priorRequests?: RequestUserInputPayload[],
  priorPending?: RequestUserInputPayload[]
) {
  const seen = new Set<string>()
  const requests: RequestUserInputPayload[] = []
  const pending: RequestUserInputPayload[] = []
  let sameRequests = true
  let samePending = true
  for (const payload of asyncPayloads.reverse()) {
    const key = requestUserInputPayloadKey(payload)
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    if (priorRequests?.[requests.length] !== payload) sameRequests = false
    requests.push(payload)
    if (key && hiddenRequestUserInputIds?.has(key)) continue
    if (priorPending?.[pending.length] !== payload) samePending = false
    pending.push(payload)
  }
  return {
    requests: sameRequests && priorRequests?.length === requests.length ? priorRequests : requests,
    pending: samePending && priorPending?.length === pending.length ? priorPending : pending,
  }
}

function pendingImplementationPlanPayload(
  message: WorkbenchMessage,
  hiddenRequestUserInputIds?: ReadonlySet<string>
): RequestUserInputPayload | null {
  if (message.role !== 'assistant' || message.status === 'streaming') return null

  const planBlock = message.blocks?.findLast(
    block => block.type === 'plan' && block.status === 'done' && Boolean(block.content.trim())
  )
  if (!planBlock) return null

  const itemId = `implementation-plan:${message.id}:${planBlock.id}`
  if (hiddenRequestUserInputIds?.has(`item:${itemId}`)) return null

  return {
    kind: 'request_user_input',
    itemId,
    questions: [
      {
        id: 'implement',
        question: CODEX_IMPLEMENT_PLAN_QUESTION,
        options: [{ label: CODEX_IMPLEMENT_PLAN_RESPONSE_LABEL }],
      },
      {
        id: 'adjustment',
        question: '否，请告知 WeWork 如何调整',
        is_other: true,
      },
    ],
  }
}
