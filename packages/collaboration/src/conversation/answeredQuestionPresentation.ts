import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import { createLastHistoryIndex, historyParts } from '@wegent/chat-core/runtime-conversation-turns'
import { getGeneratedImages } from '@wegent/chat-core/generated-images'
import {
  isAsyncRequestUserInputPayload,
  isDeliveredHumanMessage,
  isPendingRequestUserInputBlock,
  requestUserInputPayloadKey,
  visitAsyncQuestionMessages,
} from '@wegent/chat-core/runtime-user-input'
import {
  getAssistantContentPresentation,
  getAssistantRenderProjection,
  isAnsweredQuestion,
  isCancelledAssistantMessage,
} from './assistantMessagePresentation'
import { isHostActivityMessage } from './standInActivity'

const filteredMessages = new WeakMap<
  WorkbenchMessage,
  { hidden: Set<string>; visible: WorkbenchMessage; blocks: WorkbenchMessage['blocks'] }
>()
const lastDeliveredHuman = createLastHistoryIndex<WorkbenchMessage>(isDeliveredHumanMessage)

/** Only explicit replies answer questions. A delivered human message ends older async forms. */
export function questionPresentationOverrides(
  source: WorkbenchMessage[],
  resolved: WorkbenchMessage[],
  hideAnswered: boolean
) {
  const hidden = new Map<number, Set<string>>()
  let lastHuman: number | undefined
  visitAsyncQuestionMessages(source, (_, index) => {
    lastHuman ??= lastDeliveredHuman(source)
    if (index >= lastHuman) return
    for (const block of resolved[index].blocks ?? []) {
      if (
        !isPendingRequestUserInputBlock(block) ||
        !isAsyncRequestUserInputPayload(block.renderPayload)
      )
        continue
      const ids = hidden.get(index) ?? new Set<string>()
      ids.add(block.id)
      hidden.set(index, ids)
    }
  })
  if (hideAnswered) collectAnsweredSummaries(resolved, hidden)

  const overrides = new Map<number, WorkbenchMessage>()
  for (const [index, ids] of hidden) {
    overrides.set(index, withoutQuestionBlocks(source[index], resolved[index], ids))
  }
  return overrides
}

function withoutQuestionBlocks(
  source: WorkbenchMessage,
  resolved: WorkbenchMessage,
  hidden: Set<string>
) {
  const cached = filteredMessages.get(source)
  if (
    cached &&
    cached.hidden.size === hidden.size &&
    [...hidden].every(id => cached.hidden.has(id)) &&
    (cached.blocks === resolved.blocks ||
      resolved.blocks?.every((block, i) => block === cached.blocks?.[i] || hidden.has(block.id)))
  )
    return cached.visible
  const visible = {
    ...resolved,
    blocks: resolved.blocks?.filter(block => !hidden.has(block.id)),
    runtimeDisplayItems: resolved.runtimeDisplayItems?.filter(item => !hidden.has(item.id)),
  }
  filteredMessages.set(source, { hidden, visible, blocks: resolved.blocks })
  return visible
}

interface LaterResults {
  turns: Set<string>
  answers: Set<string>
  beforeNextUser: boolean
}
const answeredSummaries = new WeakMap<
  WorkbenchMessage[],
  { later: LaterResults; rows: Map<number, Set<string>> }
>()

function sameKeys(a: Set<string>, b: Set<string>) {
  if (a.size !== b.size) return false
  for (const key of a) if (!b.has(key)) return false
  return true
}

/** Hide redundant question summaries only after a later assistant reply is visible. */
function collectAnsweredSummaries(messages: WorkbenchMessage[], hidden: Map<number, Set<string>>) {
  const { history, tail } = historyParts(messages)
  const later: LaterResults = { turns: new Set(), answers: new Set(), beforeNextUser: false }
  collectResults(tail, history.length, later, hidden)
  // Stable questions depend on which results follow, not each revision of their text.
  let cached = answeredSummaries.get(history)
  if (
    !cached ||
    cached.later.beforeNextUser !== later.beforeNextUser ||
    !sameKeys(cached.later.turns, later.turns) ||
    !sameKeys(cached.later.answers, later.answers)
  ) {
    cached = { later, rows: new Map() }
    collectResults(
      history,
      0,
      {
        turns: new Set(later.turns),
        answers: new Set(later.answers),
        beforeNextUser: later.beforeNextUser,
      },
      cached.rows
    )
    answeredSummaries.set(history, cached)
  }
  for (const [index, ids] of cached.rows) {
    const pending = hidden.get(index)
    if (pending) ids.forEach(id => pending.add(id))
    else hidden.set(index, ids)
  }
}

function collectResults(
  messages: WorkbenchMessage[],
  offset: number,
  later: LaterResults,
  hidden: Map<number, Set<string>>
) {
  const { turns: turnsWithResult, answers: answeredItemsWithResult } = later
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'user') {
      if (
        message.questionReplies?.length &&
        isDeliveredHumanMessage(message) &&
        !isHostActivityMessage(message) &&
        (message.turnId ? turnsWithResult.has(message.turnId) : later.beforeNextUser)
      ) {
        for (const row of message.questionReplies) {
          const key = requestUserInputPayloadKey({
            kind: 'request_user_input',
            itemId: row.questionItemId,
            interactionScope: row.interactionScope,
          })
          if (key) answeredItemsWithResult.add(key)
        }
      }
      later.beforeNextUser = false
      continue
    }
    if (message.role !== 'assistant') continue

    const canShowResult = message.status !== 'failed' && !isCancelledAssistantMessage(message)
    const hasTextResult =
      canShowResult && Boolean(getAssistantContentPresentation(message).content.trim())
    const imageResults = new Set(
      canShowResult && message.blocks?.length
        ? getGeneratedImages(
            message.blocks.filter(block => block.status === 'done'),
            ''
          ).map(image => image.id)
        : []
    )
    if (message.blocks?.some(isAnsweredQuestion)) {
      let resultFollows = message.turnId
        ? turnsWithResult.has(message.turnId)
        : later.beforeNextUser
      const hiddenIds = hidden.get(offset + index) ?? new Set<string>()
      for (const segment of [...getAssistantRenderProjection(message).segments].reverse()) {
        if (segment.kind === 'content') {
          resultFollows ||= hasTextResult && Boolean(segment.content.trim())
          continue
        }
        for (const block of [...segment.blocks].reverse()) {
          if (imageResults.has(block.id)) resultFollows = true
          if (
            isAnsweredQuestion(block) &&
            (isAsyncRequestUserInputPayload(block.renderPayload)
              ? answeredItemsWithResult.has(requestUserInputPayloadKey(block.renderPayload) ?? '')
              : resultFollows)
          ) {
            hiddenIds.add(block.id)
          }
        }
      }
      if (hiddenIds.size) hidden.set(offset + index, hiddenIds)
    }
    if (hasTextResult || imageResults.size) {
      if (message.turnId) turnsWithResult.add(message.turnId)
      later.beforeNextUser = true
    }
  }
}
