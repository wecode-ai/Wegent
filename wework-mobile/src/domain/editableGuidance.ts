import type { ChatMessage } from '@/types/runtime'
import { unboundLocalPrompt } from './messageActivity'
import { EmptyBTree, type default as BTree } from 'sorted-btree'

// Build alongside transcript projection; text deltas do not change user positions.
export class UserMessageIndex {
  constructor(
    private readonly positions = new Map<string, number>(),
    private readonly appended: BTree<string, number> = EmptyBTree,
    private replies: BTree<string, number> = EmptyBTree,
    public unbound: BTree<string, ChatMessage> = EmptyBTree,
    public historyPrefix = 0,
    public lastLocal?: string
  ) {}

  position(id: string) {
    return this.appended.get(id) ?? this.positions.get(id)
  }

  // A live steer starts a streaming segment, so it cannot be edited in place yet.
  appendGuidance(id: string, position: number) {
    return new UserMessageIndex(
      this.positions,
      this.appended.with(id, position),
      this.replies,
      this.unbound,
      this.historyPrefix,
      this.lastLocal
    )
  }

  reply(id: string) {
    return this.replies.get(id)
  }

  private recordReply(id: string, index: number) {
    return this.position(id) !== undefined || this.replies.has(id)
      ? this.replies
      : this.replies.with(id, index)
  }

  // The first delta carrying the client ID can arrive after the row was created.
  withReply(id: string, index: number) {
    const replies = this.recordReply(id, index)
    if (replies === this.replies) return this
    const next = new UserMessageIndex(
      this.positions,
      this.appended,
      replies,
      this.unbound,
      this.historyPrefix,
      this.lastLocal
    )
    next.lastGuidance = this.lastGuidance
    next.editable = this.editable
    return next
  }

  private lastGuidance?: string
  editable?: string

  add(message: ChatMessage, position: number) {
    if (message.sessionOffset) {
      // Only skip a contiguous archived prefix. Local rows can be interleaved.
      if (position === this.historyPrefix) this.historyPrefix++
      return
    }
    const client = message.runtimeClientUserMessageId
    if (client && message.role === 'assistant' && message.subtaskId)
      this.replies = this.recordReply(client, position)
    if (message.role === 'user') {
      if (unboundLocalPrompt(message)) this.unbound = this.unbound.with(message.id, message, true)
      this.positions.set(message.id, position)
      if (message.pendingDelivery !== undefined) this.lastLocal = message.id
      this.lastGuidance = message.runtimeGuidance ? message.id : undefined
      this.editable = undefined
    } else if (message.status === 'streaming') {
      this.lastGuidance = undefined
      this.editable = undefined
    } else if (message.role === 'assistant') this.editable = this.lastGuidance
  }
}
export const userMessageIndices = new WeakMap<ChatMessage[], UserMessageIndex>()
export function userMessageIndex(messages: ChatMessage[]) {
  const cached = userMessageIndices.get(messages)
  if (cached) return cached
  const index = new UserMessageIndex()
  messages.forEach((message, i) => index.add(message, i))
  userMessageIndices.set(messages, index)
  return index
}

export function editableGuidance(messages: ChatMessage[], id: string) {
  return userMessageIndices.get(messages)?.editable === id
}
