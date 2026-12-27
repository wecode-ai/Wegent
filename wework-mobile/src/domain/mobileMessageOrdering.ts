import { runtimeAssistantViewId } from '../../../packages/chat-core/src/runtime-turn-projection'
import { preserveCompletedImageArtifact } from '../../../packages/chat-core/src/runtime-turn-merge'
import type { ChatMessage, ChatProcessingBlock } from '@/types/runtime'
import { insertMissingOrderedEntries } from '../../../packages/chat-core/src/ordered-conversation-entries'
import { UserMessageIndex, userMessageIndices } from './editableGuidance'

export function insertLocalUser(state: ChatMessage[], message: ChatMessage): ChatMessage[] {
  const users = userMessageIndices.get(state)
  const index = users?.position(message.id)
  if (index === undefined) {
    // A queued send is displayed on acceptance, which may follow its first reply.
    const reply = users?.replyBeforeReceipt(message.id)
    const turn = reply === undefined ? undefined : state[reply].subtaskId
    if (reply === undefined || !turn) return [...state, message]
    const next = state.slice()
    next.splice(reply, 0, { ...message, turnId: turn, subtaskId: turn })
    return next
  }
  // A buffered send can replay after its native item. Keep the native identity and order.
  const current = state[index]
  const attachments = current.attachments ?? message.attachments
  const questionReplies = current.questionReplies ?? message.questionReplies
  if (attachments === current.attachments && questionReplies === current.questionReplies)
    return state
  const next = state.slice()
  next[index] = { ...current, attachments, questionReplies }
  return next
}

export function bindStreamUser(
  state: ChatMessage[],
  identity: { subtaskId: string; clientUserMessageId?: string }
): ChatMessage[] {
  if (!identity.clientUserMessageId) return state
  const userIndex = userMessageIndices.get(state)?.position(identity.clientUserMessageId)
  if (userIndex === undefined) return state
  // A continuation can echo its originating client ID without owning that user.
  const boundTurn = state[userIndex].turnId ?? state[userIndex].subtaskId
  if (boundTurn && boundTurn !== identity.subtaskId) return state
  if (state[userIndex].turnId && state[userIndex].subtaskId) return state
  const user = { ...state[userIndex], subtaskId: identity.subtaskId, turnId: identity.subtaskId }
  const assistantIndex = state.findIndex(
    message => message.role === 'assistant' && message.subtaskId === identity.subtaskId
  )
  const hasEarlierUser =
    assistantIndex >= 0 &&
    state
      .slice(0, assistantIndex)
      .some(message => message.role === 'user' && message.subtaskId === identity.subtaskId)
  const target =
    assistantIndex < 0 || hasEarlierUser ? userIndex : Math.min(userIndex, assistantIndex)
  const next = state.slice()
  if (target === userIndex) next[userIndex] = user
  else {
    next.splice(userIndex, 1)
    next.splice(target, 0, user)
  }
  return next
}

export function uniqueMessages(messages: ChatMessage[]): ChatMessage[] {
  return [...indexMessages(messages).values()]
}

function indexMessages(messages: ChatMessage[], unique = new Map<string, ChatMessage>()) {
  for (const message of messages) {
    const previous = unique.get(message.id)
    const next = previous ? retainGeneratedImages(previous, message) : message
    const attachments = previous?.attachments
    unique.set(message.id, !next.attachments && attachments ? { ...next, attachments } : next)
  }
  return unique
}

// A thin page can omit the file on a completed tool. Only inspect overlapping replies.
function retainGeneratedImages(previous: ChatMessage, next: ChatMessage) {
  if (!previous.blocks?.length || !next.blocks?.length || previous.blocks === next.blocks)
    return next
  let local: Map<string, ChatProcessingBlock> | undefined
  let blocks: ChatMessage['blocks']
  for (const [index, block] of next.blocks.entries()) {
    if (block.type !== 'tool' || block.toolName !== 'image_generation') continue
    local ??= new Map(previous.blocks.map(item => [item.id, item]))
    const old = local.get(block.id)
    if (old?.type !== 'tool' || old.subtaskId !== block.subtaskId) continue
    const merged = preserveCompletedImageArtifact(
      { type: 'block', id: block.id, block: old },
      { type: 'block', id: block.id, block }
    )
    if (merged.type !== 'block' || merged.block.type !== 'tool' || merged.block === block) continue
    blocks ??= next.blocks.slice()
    blocks[index] = merged.block
  }
  return blocks ? { ...next, blocks } : next
}

export function mergeLatestMessages(
  state: ChatMessage[],
  snapshot: ChatMessage[],
  missingInputs?: ReadonlyMap<string, string>
): ChatMessage[] {
  const merged = indexMessages(state)
  const page = indexMessages(snapshot)
  const canonical: ChatMessage[] = []
  const canonicalIds = new Set<string>()
  for (const message of page.values()) {
    // A reply may reach history before either the prompt or the first live event.
    const turn = message.subtaskId
    const id = (turn && missingInputs?.get(turn)) ?? message.runtimeClientUserMessageId
    if (message.role === 'assistant' && turn && id && !page.has(id) && !canonicalIds.has(id)) {
      const local = merged.get(id)
      if (
        local?.role === 'user' &&
        (local.subtaskId === turn || (local.pendingDelivery !== undefined && !local.subtaskId))
      ) {
        canonical.push(local.subtaskId ? local : { ...local, turnId: turn, subtaskId: turn })
        canonicalIds.add(id)
      }
    }
    canonical.push(message)
    canonicalIds.add(message.id)
  }
  const ordered = insertSnapshotEntries(state, canonical, canonicalIds, merged)
  indexMessages(canonical, merged)
  let canonicalIndex = 0
  // Keep cached neighbors in place, then correct the snapshot-owned slots to native order.
  return ordered.map(message => {
    const id = canonicalIds.has(message.id) ? canonical[canonicalIndex++].id : message.id
    return merged.get(id)!
  })
}

// A running page may omit an already displayed autonomous continuation.
// Anchor the first new user after settled output, before any pending local send.
function insertSnapshotEntries(
  state: ChatMessage[],
  canonical: ChatMessage[],
  canonicalIds: ReadonlySet<string>,
  local: ReadonlyMap<string, ChatMessage>
) {
  const overlap = state.findLastIndex(message => canonicalIds.has(message.id))
  if (overlap < 0 || overlap === state.length - 1)
    return insertMissingOrderedEntries(state, canonical)

  let end = overlap + 1
  while (
    end < state.length &&
    state[end].role === 'assistant' &&
    (state[end].status === 'completed' || state[end].status === 'failed')
  )
    end++
  if (end === overlap + 1) return insertMissingOrderedEntries(state, canonical)

  const next = canonical.findLastIndex(message => local.has(message.id)) + 1
  if (canonical[next]?.role !== 'user') return insertMissingOrderedEntries(state, canonical)
  return insertMissingOrderedEntries(state, [
    ...canonical.slice(0, next),
    ...state.slice(overlap + 1, end),
    ...canonical.slice(next),
  ])
}

export interface StreamIdentity {
  taskId?: string
  subtaskId: string
  clientUserMessageId?: string
  itemId?: string
}

// Preserve the pre-read index for hydration. A delta can be the first event
// carrying the client ID, even when the reply already exists.
function indexEarlyReply(state: ChatMessage[], next: ChatMessage[], position: number) {
  const id = next[position].runtimeClientUserMessageId
  if (!id) return
  const users = userMessageIndices.get(state) ?? new UserMessageIndex()
  if (users.position(id) === undefined && users.replyBeforeReceipt(id) === undefined)
    userMessageIndices.set(next, users.withReply(id, position))
}

export function updateStreamAssistant(
  state: ChatMessage[],
  identity: StreamIdentity,
  update: (message: ChatMessage) => ChatMessage
): ChatMessage[] {
  const ownsTurn = (message: ChatMessage) =>
    message.role === 'assistant' && message.subtaskId === identity.subtaskId
  const owner = identity.itemId
    ? state.findIndex(
        message =>
          ownsTurn(message) &&
          (message.runtimeDisplayItems?.some(item => item.id === identity.itemId) ||
            message.blocks?.some(block => block.id === identity.itemId))
      )
    : -1
  const boundary = state.findLastIndex(
    message => message.role === 'user' && message.subtaskId === identity.subtaskId
  )
  const index =
    owner >= 0
      ? owner
      : state.findLastIndex((message, index) => ownsTurn(message) && index > boundary)
  if (index < 0) {
    const afterUser = boundary >= 0 && state.slice(0, boundary).some(ownsTurn)
    const message = update({
      id: runtimeAssistantViewId(
        identity.subtaskId,
        afterUser ? `after:${state[boundary].runtimeItemId ?? state[boundary].id}` : 'assistant'
      ),
      taskId: identity.taskId,
      subtaskId: identity.subtaskId,
      runtimeClientUserMessageId: identity.clientUserMessageId,
      role: 'assistant',
      content: '',
      status: 'pending',
      createdAt: Date.now(),
    })
    const position = boundary < 0 ? state.length : boundary + 1
    const next = state.slice()
    next.splice(position, 0, message)
    if (position === state.length) indexEarlyReply(state, next, position)
    return next
  }

  const message = state[index]
  const next = state.slice()
  next[index] = update({
    ...message,
    taskId: identity.taskId ?? message.taskId,
    runtimeClientUserMessageId: message.runtimeClientUserMessageId ?? identity.clientUserMessageId,
  })
  if (!message.runtimeClientUserMessageId && identity.clientUserMessageId)
    indexEarlyReply(state, next, index)
  return next
}
