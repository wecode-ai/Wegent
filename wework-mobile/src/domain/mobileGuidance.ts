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
import { userMessageIndices } from './editableGuidance'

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

export function projectMobileGuidance(
  messages: ChatMessage[],
  incoming: ChatMessage
): ChatMessage[] {
  const index = userMessageIndices.get(messages)?.position(incoming.id) ?? messages.length
  const existing = messages[index]
  // Delivery can win the race with HTTP. A late receipt may only supply attachments.
  if (existing && (!existing.runtimeGuidance || existing.status === 'completed')) {
    if (existing.attachments?.length || !incoming.attachments?.length) return messages
    const next = messages.slice()
    next[index] = { ...existing, attachments: incoming.attachments }
    return applyActivityDelta(messages, next, 0)
  }
  const user = { ...existing, ...incoming, content: existing?.content || incoming.content }
  const next = messages.slice()
  next[index] = user
  const turn = user.subtaskId
  let delta = activeMessage(user) - activeMessage(existing)
  if (!turn) return applyActivityDelta(messages, next, delta)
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
  const after = next[index + 1]
  if (after?.role === 'assistant') {
    if (after.blocks?.[0]?.id === block.id) {
      next[index + 1] = {
        ...after,
        subtaskId: turn,
        turnId: turn,
        blocks: [block, ...after.blocks.slice(1)],
      }
    }
    return applyActivityDelta(messages, next, delta)
  }
  const before = next[index - 1]
  if (before?.role === 'assistant' && before.subtaskId === turn) {
    delta -= activeMessage(before)
    next[index - 1] = { ...before, status: 'completed', runtimeGuidanceSplitBefore: true }
  }
  next.splice(index + 1, 0, {
    id: mobileAssistantViewId(turn, user),
    taskId: user.taskId,
    subtaskId: turn,
    turnId: turn,
    role: 'assistant',
    content: '',
    createdAt: user.createdAt,
    status: after ? 'completed' : 'streaming',
    ...(after && { runtimeGuidanceSplitBefore: true }),
    runtimeGuidanceContinuation: true,
    blocks: [block],
    runtimeDisplayItems: [{ type: 'block', id: block.id }],
  })
  return applyActivityDelta(messages, next, delta + activeMessage(next[index + 1]))
}
