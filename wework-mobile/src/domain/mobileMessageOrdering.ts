import { rebindUploadPreviews } from './mobileUploadPreview'
import { activeMessage, applyActivityDelta } from './messageActivity'
import { runtimeAssistantViewId } from '../../../packages/chat-core/src/runtime-turn-projection'
import type { ChatMessage } from '@/types/runtime'
import { isActiveStatus, isTerminalBlockStatus } from './mobileProcessingBlocks'
import { insertMissingOrderedEntries } from '../../../packages/chat-core/src/ordered-conversation-entries'

export function bindStreamUser(
  state: ChatMessage[],
  identity: { subtaskId: string; clientUserMessageId?: string }
): ChatMessage[] {
  if (!identity.clientUserMessageId) return state
  const userIndex = state.findIndex(
    message => message.role === 'user' && message.id === identity.clientUserMessageId
  )
  if (userIndex < 0) return state
  // A continuation can echo its originating client ID without owning that user.
  const boundTurn = state[userIndex].turnId ?? state[userIndex].subtaskId
  if (boundTurn && boundTurn !== identity.subtaskId) return state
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
  if (
    target === userIndex &&
    state[userIndex].subtaskId === identity.subtaskId &&
    state[userIndex].turnId === identity.subtaskId
  )
    return state
  const otherMessages = state.filter((_, index) => index !== userIndex)
  return [...otherMessages.slice(0, target), user, ...otherMessages.slice(target)]
}

export function uniqueMessages(messages: ChatMessage[], newer?: ChatMessage[]): ChatMessage[] {
  const indexed = indexMessages(messages)
  // Only index the incoming page. The current list already has unique IDs.
  if (!newer || !indexed.size) return newer ?? [...indexed.values()]
  let tail = newer
  for (let i = 0; i < newer.length && indexed.size; i++) {
    const row = newer[i]
    const previous = indexed.get(row.id)
    if (!previous) continue
    indexed.delete(row.id)
    if (!row.attachments && previous.attachments) {
      if (tail === newer) tail = newer.slice()
      tail[i] = { ...row, attachments: previous.attachments }
    }
  }
  return indexed.size ? [...indexed.values()].concat(tail) : tail
}

function indexMessages(messages: ChatMessage[], unique = new Map<string, ChatMessage>()) {
  for (const message of messages) {
    const attachments = unique.get(message.id)?.attachments
    unique.set(
      message.id,
      !message.attachments && attachments ? { ...message, attachments } : message
    )
  }
  return unique
}

export function withDisplayItems(items: NonNullable<ChatMessage['runtimeDisplayItems']>) {
  return {
    runtimeDisplayItems: items,
    content: items
      .flatMap(item => (item.type === 'assistant_text' ? [item.content] : []))
      .join('\n\n'),
  }
}

function preserveLiveProgress(live: ChatMessage, next: ChatMessage) {
  const current = live.runtimeDisplayItems ?? []
  const items = next.runtimeDisplayItems ?? []
  const positions = new Map(current.map((item, index) => [item.id, index]))
  let shared = -1
  const snapshot = items.map(item => {
    const position = positions.get(item.id)
    const prior = position === undefined ? undefined : current[position]
    if (position !== undefined) shared = Math.max(shared, position)
    if (item.type !== 'assistant_text') return item
    return prior?.type === 'assistant_text' && prior.content.startsWith(item.content) ? prior : item
  })
  const existing = new Map(live.blocks?.map(block => [block.id, block]))
  const blocks = (next.blocks ?? []).map(block => {
    const local = existing.get(block.id)
    return local?.type === block.type &&
      isTerminalBlockStatus(local.status) &&
      isActiveStatus(block.status)
      ? local
      : block
  })
  // Distinct items may start with the same words. Only shared identities
  // establish coverage. Explicit replacements are applied by the event reducer.
  const tail = current.slice(shared + 1)
  const ordered = snapshot.concat(tail)
  const tailIds = new Set(tail.map(item => item.id))
  const extra = live.blocks?.filter(block => tailIds.has(block.id)) ?? []
  if (!items.length && next.content && !live.content.startsWith(next.content)) return next
  return {
    ...next,
    ...(ordered.length && (current.length || next.content)
      ? withDisplayItems(ordered)
      : { content: live.content || next.content }),
    ...(blocks.length || extra.length ? { blocks: blocks.concat(extra) } : {}),
    status: 'streaming' as const,
  }
}

export function mergeLatestMessages(
  state: ChatMessage[],
  snapshot: ChatMessage[],
  running = false
): ChatMessage[] {
  const merged = indexMessages(state)
  const canonical = uniqueMessages(snapshot).map(next => {
    const live = merged.get(next.id)
    if (
      live?.role === 'user' &&
      next.role === 'user' &&
      live.attachments?.length &&
      next.attachments?.length
    ) {
      const attachments = rebindUploadPreviews(live.attachments, next.attachments)
      if (attachments !== next.attachments) return { ...next, attachments }
    }
    // Reconcile only a running view of the same turn. Terminal snapshots win.
    if (
      running &&
      next.role === 'assistant' &&
      live?.role === 'assistant' &&
      live.subtaskId &&
      live.subtaskId === next.subtaskId &&
      (next.status === 'pending' || next.status === 'streaming')
    ) {
      if (live.status === 'completed' || live.status === 'failed') return live
      if (live.status === 'streaming') return preserveLiveProgress(live, next)
    }
    return next
  })
  const canonicalIds = new Set(canonical.map(message => message.id))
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
  // The subscription may deliver the first reply before the initial question page.
  const question = canonical.at(-1)
  if (
    overlap < 0 &&
    state.some(
      m =>
        m.role === 'assistant' &&
        (m.status === 'streaming' ||
          (question?.role === 'user' && question.subtaskId && m.subtaskId === question.subtaskId))
    )
  ) {
    return [...canonical, ...state]
  }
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
      role: 'assistant',
      content: '',
      status: 'pending',
      createdAt: Date.now(),
    })
    const position = boundary < 0 ? state.length : boundary + 1
    return applyActivityDelta(
      state,
      [...state.slice(0, position), message, ...state.slice(position)],
      activeMessage(message)
    )
  }

  const previous = state[index]!
  const next = state.slice()
  next[index] = update({ ...previous, taskId: identity.taskId ?? previous.taskId })
  return applyActivityDelta(state, next, activeMessage(next[index]) - activeMessage(previous))
}
