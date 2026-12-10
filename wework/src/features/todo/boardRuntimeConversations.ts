import type { ExecutorRuntimeClient } from '@/api/executorAccess'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  getRuntimeConversationTurns,
  reconcileRuntimeConversationSnapshot,
  replaceRuntimeConversationSnapshot,
  runtimeConversationKey,
} from '@/features/workbench/runtimeConversationCache'
import {
  isRuntimePaneTranscriptConfirmedIdle,
  projectRuntimePaneTranscript,
} from '@/features/workbench/runtimeTaskLifecycle/projection'
import { boardRuntimeReadKey } from './boardRuntimeReadKey'

export interface BoardTranscriptRead {
  address: RuntimeTaskAddress
  signature: string
  includeFullContent: boolean
}
type TranscriptReader = ExecutorRuntimeClient['getRuntimeTranscript']
interface ReadAttempt {
  request: BoardTranscriptRead
  read: TranscriptReader
  scope: string
}

interface ReadSlot {
  next: ReadAttempt
  running: boolean
}

/** One card shares preload attempts while each summary observes its own live turns. */
export class BoardRuntimeConversations {
  private readers = new Map<TranscriptReader, Map<string, number>>()
  private slots = new Map<string, ReadSlot>()

  observe(reads: BoardTranscriptRead[], read: TranscriptReader | undefined): () => void {
    if (!read) return () => undefined
    const scopes = new Set<string>()
    const observed = this.readers.get(read) ?? new Map<string, number>()
    this.readers.set(read, observed)
    const seen = new Set<string>()
    for (const request of reads) {
      const scope = boardRuntimeReadKey(request.address)
      if (!scopes.has(scope)) {
        scopes.add(scope)
        observed.set(scope, (observed.get(scope) ?? 0) + 1)
      }
      const key = runtimeConversationKey(request.address)
      if (seen.has(key)) continue
      seen.add(key)
      const next = { request, read, scope }
      const previous = this.slots.get(key)
      if (previous?.next.read === read && previous.next.scope === scope) {
        if (previous.next.request.signature === request.signature) continue
        previous.next = next
        void this.load(key, previous)
      } else {
        const slot = { next, running: false }
        this.slots.set(key, slot)
        void this.load(key, slot)
      }
    }
    return () => {
      for (const scope of scopes) {
        const remaining = observed.get(scope)! - 1
        if (remaining) observed.set(scope, remaining)
        else observed.delete(scope)
      }
      if (!observed.size) this.readers.delete(read)
    }
  }

  private async load(key: string, slot: ReadSlot): Promise<void> {
    if (slot.running) return
    const attempt = slot.next
    const { address, includeFullContent } = attempt.request
    const { read } = attempt
    const isObserved = () =>
      this.slots.get(key) === slot && this.readers.get(read)?.has(attempt.scope)
    if (!isObserved()) {
      // A detached pending read was never delivered; the next observer may retry.
      this.slots.delete(key)
      return
    }
    slot.running = true
    const turnsBeforeRead = getRuntimeConversationTurns(address)
    try {
      const response = await read({ ...address, limit: 20, includeFullContent })
      if (!isObserved()) {
        if (this.slots.get(key) === slot && slot.next === attempt) this.slots.delete(key)
        return
      }
      const transcript = projectRuntimePaneTranscript(response)
      if (transcript.fullContent === true && isRuntimePaneTranscriptConfirmedIdle(transcript)) {
        // A board read must not retract progress published while it was pending.
        if (getRuntimeConversationTurns(address) === turnsBeforeRead)
          replaceRuntimeConversationSnapshot(address, transcript.turns)
      } else {
        reconcileRuntimeConversationSnapshot(address, transcript.turns)
      }
    } catch (error) {
      if (isObserved()) {
        console.warn('[Wework project board] failed to preload task conversation', {
          address,
          error,
        })
      } else if (this.slots.get(key) === slot && slot.next === attempt) {
        this.slots.delete(key)
      }
    } finally {
      slot.running = false
      // The newest read subsumes all invalidations accumulated during the last read.
      if (this.slots.get(key) === slot && slot.next !== attempt) void this.load(key, slot)
    }
  }
}
