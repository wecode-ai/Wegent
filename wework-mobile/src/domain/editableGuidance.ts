import type { ChatMessage } from '@/types/runtime'
import { EmptyBTree, type default as BTree } from 'sorted-btree'

// Build alongside transcript projection; text deltas do not change user positions.
export class UserMessageIndex {
  constructor(
    private readonly positions = new Map<string, number>(),
    private readonly appended: BTree<string, number> = EmptyBTree,
    public lastLocal?: string,
    private replies: BTree<string, number> = EmptyBTree
  ) {}

  position(id: string) {
    return this.appended.get(id) ?? this.positions.get(id)
  }

  replyBeforeReceipt(id: string) {
    return this.replies.get(id)
  }

  withReply(id: string, position: number) {
    return new UserMessageIndex(
      this.positions,
      this.appended,
      this.lastLocal,
      this.replies.with(id, position)
    )
  }

  // A live steer starts a streaming segment, so it cannot be edited in place yet.
  appendGuidance(id: string, position: number) {
    return new UserMessageIndex(
      this.positions,
      this.appended.with(id, position),
      this.lastLocal,
      this.replies
    )
  }

  private lastGuidance?: string
  editable?: string

  add(message: ChatMessage, position: number) {
    const clientId = message.runtimeClientUserMessageId
    if (
      message.role === 'assistant' &&
      clientId &&
      !this.positions.has(clientId) &&
      !this.replies.has(clientId)
    )
      this.replies = this.replies.with(clientId, position)
    if (message.role === 'user') {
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
export function editableGuidance(messages: ChatMessage[], id: string) {
  return userMessageIndices.get(messages)?.editable === id
}
