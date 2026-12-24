import type { ChatMessage } from '@/types/runtime'

// Build alongside transcript projection; text deltas do not change user positions.
export class UserMessageIndex {
  readonly positions = new Map<string, number>()
  private lastGuidance?: string
  editable?: string

  add(message: ChatMessage, position: number) {
    if (message.role === 'user') {
      this.positions.set(message.id, position)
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
