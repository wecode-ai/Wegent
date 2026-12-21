import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { OrderedItemList } from '@wegent/collaboration/platform'
import { mergeProjectChatMessages } from './taskAiExecution'

interface MessageEntry {
  message: ProjectChatMessage
  ordinal: number
}

function compareEntries(left: MessageEntry, right: MessageEntry) {
  return left.message.sequenceNumber - right.message.sequenceNumber || left.ordinal - right.ordinal
}

function runtimeAddress(message: ProjectChatMessage) {
  return message.sender.type === 'agent' ? (message.runtimeAddress ?? undefined) : undefined
}

/** Index the current messages and retain immutable ordered views for rendering. */
export class TaskActivityMessages {
  private readonly byId = new Map<string, MessageEntry>()
  private readonly byTrigger = new Map<string, Set<string>>()
  private readonly ordered = new OrderedItemList<MessageEntry>(compareEntries)
  private readonly runtimeMessages = new OrderedItemList<MessageEntry>(compareEntries)
  private ordinal = 0
  private readonly deleted = new Set<string>()

  // A page requested before deletion can still arrive on the current subscription.
  beginSubscription() {
    this.deleted.clear()
  }

  remove(id: string) {
    this.deleted.add(id)
    const entry = this.byId.get(id)
    if (!entry) return
    this.byId.delete(id)
    this.ordered.remove(entry)
    if (runtimeAddress(entry.message)) this.runtimeMessages.remove(entry)
    this.unlinkTrigger(entry.message.triggerMessageId, id)
  }

  private unlinkTrigger(trigger: string | null | undefined, id: string) {
    if (trigger) {
      const ids = this.byTrigger.get(trigger)
      ids?.delete(id)
      if (!ids?.size) this.byTrigger.delete(trigger)
    }
  }

  get(id: string): ProjectChatMessage | undefined {
    return this.byId.get(id)?.message
  }

  set(message: ProjectChatMessage) {
    if (this.deleted.has(message.messageId)) return
    const previous = this.byId.get(message.messageId)
    if (previous?.message === message) return
    const entry = { message, ordinal: previous?.ordinal ?? this.ordinal++ }
    const sequenceChanged = previous && previous.message.sequenceNumber !== message.sequenceNumber
    if (sequenceChanged) this.ordered.remove(previous)
    this.ordered.insert(entry)

    const previousAddress = previous && runtimeAddress(previous.message)
    const address = runtimeAddress(message)
    if (
      sequenceChanged ||
      previousAddress?.deviceId !== address?.deviceId ||
      previousAddress?.taskId !== address?.taskId
    ) {
      if (previous && previousAddress) this.runtimeMessages.remove(previous)
      if (address) this.runtimeMessages.insert(entry)
    }

    const previousTrigger = previous?.message.triggerMessageId
    const trigger = message.triggerMessageId
    if (previousTrigger !== trigger) {
      this.unlinkTrigger(previousTrigger, message.messageId)
      if (trigger) {
        const ids = this.byTrigger.get(trigger) ?? new Set<string>()
        ids.add(message.messageId)
        this.byTrigger.set(trigger, ids)
      }
    }
    this.byId.set(message.messageId, entry)
  }

  merge(incoming: ProjectChatMessage[], verifiedSourceIds?: ReadonlySet<string>) {
    // The existing merge operates independently per message ID. Keep its
    // timestamp, terminal-state and viewer-source rules for every entry.
    for (const message of incoming) {
      const previous = this.get(message.messageId)
      this.set(
        previous ? mergeProjectChatMessages([previous], [message], verifiedSourceIds)[0] : message
      )
    }
  }

  snapshot(): () => ProjectChatMessage[] {
    const view = this.ordered.snapshot()
    let array: ProjectChatMessage[] | undefined
    return () => (array ??= Array.from(view, entry => entry.message))
  }

  notificationCandidates(sourceIds: string[] | undefined, issueId: string) {
    const ids = new Set<string>()
    for (const id of sourceIds ?? []) {
      ids.add(id)
      for (const child of this.byTrigger.get(id) ?? []) ids.add(child)
    }
    const candidates: ProjectChatMessage[] = []
    for (const id of ids) {
      const message = this.get(id)
      if (message?.taskId === issueId) candidates.push(message)
    }
    return candidates
  }

  *runtimeAddresses() {
    for (const entry of this.runtimeMessages) {
      const address = runtimeAddress(entry.message)
      if (address) yield address
    }
  }
}
