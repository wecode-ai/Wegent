import type { ChatMessage } from '@/types/runtime'

// Transcript arrays are immutable. Hydration counts during projection, live edits update only the changed rows.
const counts = new WeakMap<readonly ChatMessage[], number>()

// A local send may be accepted before the runtime identifies its turn.
export function unboundLocalPrompt(message: ChatMessage) {
  return (
    message.role === 'user' &&
    message.pendingDelivery !== undefined &&
    !message.subtaskId &&
    !message.turnId &&
    !message.runtimeGuidance
  )
}

export function activeMessage(message?: ChatMessage): number {
  return message?.status === 'streaming' || message?.status === 'pending' ? 1 : 0
}

export function recordMessageActivity(messages: readonly ChatMessage[], count: number) {
  counts.set(messages, count)
}

export function applyActivityDelta(previous: ChatMessage[], next: ChatMessage[], delta: number) {
  const count = counts.get(previous) ?? (previous.length ? undefined : 0)
  if (count !== undefined) counts.set(next, count + delta)
  return next
}

export function hasActiveMessage(messages: readonly ChatMessage[]): boolean {
  let count = counts.get(messages)
  if (count === undefined) {
    // Standalone snapshots can enter the list without passing through the live reducer.
    count = 0
    for (const message of messages) count += activeMessage(message)
    counts.set(messages, count)
  }
  return count > 0
}
