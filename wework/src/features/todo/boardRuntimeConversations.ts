import type { ProjectChatClient } from '@wegent/chat-core'
import { transcriptRangeFromPage } from '@wegent/chat-core/runtime-transcript-page'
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
const LIVE_TRANSCRIPT_INTERVAL_MS = 250

function transcriptQueueKey(address: RuntimeTaskAddress): string {
  const authority = address.projectSession
  return JSON.stringify([runtimeConversationKey(address), authority?.projectId, authority?.issueId])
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
  private inFlightReads = new Map<string, Promise<void>>()

  observe(reads: BoardTranscriptRead[], read: TranscriptReader | undefined): () => void {
    if (!read) return () => undefined
    const scopes = new Set<string>()
    const observed = this.readers.get(read) ?? new Map<string, number>()
    this.readers.set(read, observed)
    for (const request of reads) {
      const scope = boardRuntimeReadKey(request.address)
      if (scopes.has(scope)) continue
      scopes.add(scope)
      observed.set(scope, (observed.get(scope) ?? 0) + 1)
      const key = transcriptQueueKey(request.address)
      const next = { request, read, scope }
      const previous = this.slots.get(key)
      if (previous?.next.read === read) {
        if (previous.next.scope === scope && previous.next.request.signature === request.signature)
          continue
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
      scopes.clear()
      if (!observed.size && this.readers.get(read) === observed) this.readers.delete(read)
    }
  }

  observeProgress(
    request: BoardTranscriptRead,
    read: NonNullable<TranscriptReader>,
    client: Pick<ProjectChatClient, 'subscribeRuntimeTranscriptChanges'>
  ): () => void {
    const { address } = request
    const { projectSession } = address
    if (!projectSession || !client.subscribeRuntimeTranscriptChanges) return () => undefined

    const key = transcriptQueueKey(address)
    let timer: ReturnType<typeof setTimeout> | undefined
    let release: (() => void) | undefined
    let detached = false
    let inFlight = false
    let pending = false
    const schedule = () => {
      if (detached || !pending || timer || inFlight) return
      timer = setTimeout(() => {
        timer = undefined
        pending = false
        inFlight = true
        void this.readTranscript(
          { ...request, includeFullContent: false },
          read,
          key,
          () => !detached
        ).finally(() => {
          inFlight = false
          schedule()
        })
      }, LIVE_TRANSCRIPT_INTERVAL_MS)
    }
    void client
      .subscribeRuntimeTranscriptChanges(
        {
          projectId: projectSession.projectId,
          itemId: projectSession.issueId,
        },
        () => {
          pending = true
          schedule()
        }
      )
      .then(unsubscribe => {
        if (detached) unsubscribe()
        else release = unsubscribe
      })
      .catch(error => {
        if (!detached)
          console.warn('[Wework project board] failed to observe transcript progress', error)
      })

    return () => {
      detached = true
      clearTimeout(timer)
      release?.()
    }
  }

  private async load(key: string, slot: ReadSlot): Promise<void> {
    if (slot.running) return
    const attempt = slot.next
    const isObserved = () =>
      this.slots.get(key) === slot && this.readers.get(attempt.read)?.has(attempt.scope)
    slot.running = true
    try {
      await this.readTranscript(
        attempt.request,
        attempt.read,
        key,
        () => isObserved() && slot.next === attempt
      )
      if (!isObserved() && this.slots.get(key) === slot && slot.next === attempt) {
        this.slots.delete(key)
      }
    } finally {
      slot.running = false
      // The newest read subsumes all invalidations accumulated during the last read.
      if (this.slots.get(key) === slot && slot.next !== attempt) void this.load(key, slot)
    }
  }

  private async readTranscript(
    { address, includeFullContent }: BoardTranscriptRead,
    read: TranscriptReader,
    key: string,
    isObserved: () => boolean | undefined
  ): Promise<void> {
    const execute = async () => {
      if (!isObserved()) return
      const turnsBeforeRead = getRuntimeConversationTurns(address)
      try {
        const response = await read({ ...address, limit: 20, includeFullContent })
        if (!isObserved()) return
        const transcript = projectRuntimePaneTranscript(response)
        if (transcript.fullContent === true && isRuntimePaneTranscriptConfirmedIdle(transcript)) {
          if (getRuntimeConversationTurns(address) === turnsBeforeRead) {
            replaceRuntimeConversationSnapshot(
              address,
              transcript.turns,
              transcriptRangeFromPage(transcript)
            )
          }
        } else {
          reconcileRuntimeConversationSnapshot(address, transcript.turns)
        }
      } catch (error) {
        if (isObserved()) {
          console.warn('[Wework project board] failed to read task conversation', {
            address,
            error,
          })
        }
      }
    }
    const previous = this.inFlightReads.get(key)
    const reading = previous ? previous.then(execute) : execute()
    this.inFlightReads.set(key, reading)
    try {
      await reading
    } finally {
      if (this.inFlightReads.get(key) === reading) this.inFlightReads.delete(key)
    }
  }
}
