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

type TranscriptReader = ExecutorRuntimeClient['getRuntimeTranscript']

/** One card shares preload attempts while each summary observes its own live turns. */
export class BoardRuntimeConversations {
  private observations = new WeakMap<TranscriptReader, Map<string, number>>()
  private attempted = new Map<string, { read: TranscriptReader; signature: string }>()
  private inFlightReads = new Map<string, Promise<void>>()
  private requested = new Map<string, number>()
  private applied = new Map<string, number>()

  observe(reads: BoardTranscriptRead[], read: TranscriptReader | undefined): () => void {
    if (!read) return () => undefined
    const registered = this.observations.get(read) ?? new Map<string, number>()
    this.observations.set(read, registered)
    const scopes = new Set(reads.map(request => boardRuntimeReadKey(request.address)))
    for (const scope of scopes) {
      registered.set(scope, (registered.get(scope) ?? 0) + 1)
    }
    const seen = new Set<string>()
    for (const request of reads) {
      const key = runtimeConversationKey(request.address)
      if (seen.has(key)) continue
      seen.add(key)
      this.load(request, read, key)
    }
    return () => {
      for (const scope of scopes) {
        const count = registered.get(scope) ?? 0
        if (count <= 1) registered.delete(scope)
        else registered.set(scope, count - 1)
      }
      scopes.clear()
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

    const key = runtimeConversationKey(address)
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
        void this.load(request, read, key, () => !detached).finally(() => {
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

  private async load(
    request: BoardTranscriptRead,
    read: NonNullable<TranscriptReader>,
    key: string,
    observingProgress?: () => boolean
  ) {
    if (observingProgress) {
      await this.inFlightReads.get(key)
      if (!observingProgress()) return
    }
    const previous = this.attempted.get(key)
    if (!observingProgress && previous?.read === read && previous.signature === request.signature)
      return
    const attempt = { read, signature: request.signature }
    this.attempted.set(key, attempt)
    const sequence = (this.requested.get(key) ?? 0) + 1
    this.requested.set(key, sequence)
    const { address } = request
    const scope = boardRuntimeReadKey(address)
    const includeFullContent = !observingProgress && request.includeFullContent
    const turnsBeforeRead = getRuntimeConversationTurns(address)
    const isObserved = () => {
      if (observingProgress ? observingProgress() : this.observations.get(read)?.has(scope)) {
        return true
      }
      // A detached pending read was never delivered; a future observer may request it again.
      if (this.attempted.get(key) === attempt) this.attempted.delete(key)
      return false
    }
    const reading = read({ ...address, limit: 20, includeFullContent })
      .then(response => {
        if (!isObserved() || sequence < (this.applied.get(key) ?? 0)) return
        this.applied.set(key, sequence)
        const transcript = projectRuntimePaneTranscript(response)
        if (transcript.fullContent === true && isRuntimePaneTranscriptConfirmedIdle(transcript)) {
          // A board read must not retract progress published while it was pending.
          if (getRuntimeConversationTurns(address) !== turnsBeforeRead) return
          replaceRuntimeConversationSnapshot(
            address,
            transcript.turns,
            transcriptRangeFromPage(transcript)
          )
        } else {
          reconcileRuntimeConversationSnapshot(address, transcript.turns)
        }
      })
      .catch(error => {
        if (!isObserved()) return
        console.warn('[Wework project board] failed to preload task conversation', {
          address,
          error,
        })
      })
    this.inFlightReads.set(key, reading)
    await reading
    if (this.inFlightReads.get(key) === reading) this.inFlightReads.delete(key)
  }
}
