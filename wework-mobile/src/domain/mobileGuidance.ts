import { activeMessage, applyActivityDelta } from './messageActivity'
import {
  createResponseApiStreamState,
  emitResponseApiEvent,
} from '../../../packages/chat-core/src/response-api-stream'
import {
  projectedGuidanceBlock,
  runtimeAssistantViewId,
} from '../../../packages/chat-core/src/runtime-turn-projection'
import type { ChatMessage, ChatToolBlock } from '@/types/runtime'
import { userMessageIndex, userMessageIndices } from './editableGuidance'
import { displayItems, withDisplayItems } from './mobileDisplayItems'
import { sameMessageTurn } from './transcriptRows'

// A steer receipt, an applied event and a restored prompt all carry the
// client ID. The native item ID remains on the user for history pagination.
export function mobileAssistantViewId(
  turn: string,
  user?: Pick<ChatMessage, 'id' | 'runtimeGuidance' | 'runtimeItemId'>
) {
  if (!user) return runtimeAssistantViewId(turn)
  const anchor = user.runtimeGuidance ? user.id : (user.runtimeItemId ?? user.id)
  return runtimeAssistantViewId(turn, 'after:' + anchor)
}

// Only the applied event (or a canonical transcript) confirms the steer.
export function applyGuidanceEvent(messages: ChatMessage[], payload: Record<string, unknown>) {
  let result = messages
  emitResponseApiEvent(
    {
      onGuidanceApplied(event) {
        const id = event.clientGuidanceId
        if (!id || !event.subtaskId) return
        result = projectMobileGuidance(messages, {
          id,
          role: 'user',
          runtimeGuidance: true,
          content: event.message,
          taskId: event.taskId,
          subtaskId: event.subtaskId,
          turnId: event.subtaskId,
          createdAt: event.appliedAtMs,
          status: 'completed',
        })
      },
    },
    'response.guidance.applied',
    payload,
    createResponseApiStreamState()
  )
  return result
}

// A receipt may have split the old turn before the executor corrected the
// target. Rejoin that turn's output, removing only the provisional steer.
function removePendingSplit(rows: ChatMessage[], index: number, blockId: string) {
  const steer = rows[index]!
  const after = rows[index + 1]
  if (
    after?.role !== 'assistant' ||
    after.blocks?.[0]?.id !== blockId ||
    !sameMessageTurn(steer, after)
  ) {
    rows.splice(index, 1)
    return
  }
  const before = rows[index - 1]
  const prefix = before?.role === 'assistant' && sameMessageTurn(before, after) ? before : undefined
  const items = displayItems(after).filter(item => item.type !== 'block' || item.id !== blockId)
  const blocks = after.blocks.slice(1)
  rows.splice(index, 2)
  if (
    !items.length &&
    !blocks.length &&
    !after.fileChanges &&
    !after.error &&
    !after.streamingThinkingContent &&
    !after.stoppedNotice
  ) {
    if (prefix)
      rows[index - 1] = { ...prefix, runtimeGuidanceSplitBefore: after.runtimeGuidanceSplitBefore }
    return
  }
  const joined = {
    ...prefix,
    ...after,
    id: prefix?.id ?? mobileAssistantViewId(steer.subtaskId!),
    createdAt: prefix?.createdAt ?? after.createdAt,
    status: prefix && activeMessage(after) ? prefix.status : after.status,
    runtimeClientUserMessageId:
      prefix?.runtimeClientUserMessageId ?? after.runtimeClientUserMessageId,
    runtimeGuidanceSplitBefore: after.runtimeGuidanceSplitBefore,
    runtimeGuidanceContinuation: prefix?.runtimeGuidanceContinuation,
    blocks: [...(prefix?.blocks ?? []), ...blocks],
    ...withDisplayItems(prefix ? [...displayItems(prefix), ...items] : items),
  }
  if (prefix) rows[index - 1] = joined
  else rows.splice(index, 0, joined)
}

export function projectMobileGuidance(
  messages: ChatMessage[],
  incoming: ChatMessage
): ChatMessage[] {
  let index = userMessageIndices.get(messages)?.position(incoming.id) ?? messages.length
  const existing = messages[index]
  if (existing && (!existing.runtimeGuidance || existing.status === 'completed')) return messages
  const user = { ...existing, ...incoming, content: existing?.content || incoming.content }
  const next = messages.slice()
  const turn = user.subtaskId
  let delta = activeMessage(user) - activeMessage(existing)
  if (!turn) {
    next[index] = user
    return applyActivityDelta(messages, next, delta)
  }
  const block = projectedGuidanceBlock(
    {
      id: user.id,
      role: 'user',
      content: user.content,
      status: user.status === 'pending' ? 'pending' : 'done',
      createdAt: new Date(user.createdAt).toISOString(),
    },
    turn
  ) as ChatToolBlock
  const moved =
    existing?.subtaskId && existing.subtaskId !== turn && incoming.status === 'completed'
  if (moved) {
    removePendingSplit(next, index, block.id)
    index = next.length
  }
  next[index] = user
  // A steer creates a new row in the same session. A pending receipt can name
  // a different turn, so validate its owner again when the steer applies.
  const before = next[index - 1]
  const previous =
    before?.role === 'assistant' && sameMessageTurn(before, user) ? before : undefined
  const after = next[index + 1]
  const owner = after?.role === 'assistant' && sameMessageTurn(after, user) ? after : previous
  const identity = {
    taskId: user.taskId ?? owner?.taskId,
    threadId: owner?.taskId ? owner.threadId : undefined,
    sessionOffset: user.sessionOffset,
    subtaskId: turn,
    turnId: turn,
  }
  if (after?.role === 'assistant') {
    if (after.blocks?.[0]?.id === block.id) {
      next[index + 1] = {
        ...after,
        ...identity,
        blocks: [block, ...after.blocks.slice(1)],
      }
    }
    return applyActivityDelta(messages, next, delta)
  }
  if (previous) {
    delta -= activeMessage(previous)
    next[index - 1] = { ...previous, status: 'completed', runtimeGuidanceSplitBefore: true }
  }
  next.splice(index + 1, 0, {
    id: mobileAssistantViewId(turn, user),
    ...identity,
    role: 'assistant',
    content: '',
    createdAt: user.createdAt,
    status: after ? 'completed' : 'streaming',
    ...(after && { runtimeGuidanceSplitBefore: true }),
    runtimeGuidanceContinuation: true,
    blocks: [block],
    runtimeDisplayItems: [{ type: 'block', id: block.id }],
  })
  if (moved) {
    // Even a same-length correction can move the user past the new turn's opening.
    userMessageIndex(next)
    return next
  }
  return applyActivityDelta(messages, next, delta + activeMessage(next[index + 1]))
}
