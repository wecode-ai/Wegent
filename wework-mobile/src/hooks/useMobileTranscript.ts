import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import { chatReducer, type ChatAction } from '@/domain/chatReducer'
import { uniqueMessages } from '@/domain/mobileMessageOrdering'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import {
  excludeSupersededMessages,
  hydrateRuntimeTranscript,
  transcriptEventIdentity,
} from '@/domain/runtimeTranscriptHydration'
import { requestUserInputResponseKey } from '../../../packages/chat-core/src/runtime-user-input'
import { MobileTransportError } from '@/services/mobileAbort'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { RuntimeSessionCache } from '@/services/runtimeSessionCache'
import type { TranscriptPreview } from '@/services/transcriptPreview'
import { recordMobileDiagnostic, recordMobileDiagnosticFailure } from '@/services/mobileDiagnostics'
import type { ChatMessage, RuntimeTaskAddress, RuntimeTranscriptResponse } from '@/types/runtime'

// The PC bounds apply to live snapshots. Disk previews are presentation-only.
const MAX_CONVERSATIONS = 50
const IDLE_TTL_MS = 5 * 60 * 1000

function accessDenied(cause: unknown) {
  if (!cause || typeof cause !== 'object') return false
  const { status, code } = cause as { status?: number; code?: string }
  return (
    status === 401 ||
    status === 403 ||
    code === 'remote_control_disabled' ||
    code === 'permission_denied' ||
    code === 'project_session_access_denied'
  )
}

interface ConversationSnapshot {
  deviceId: string
  store?: TranscriptPreview
  previewRead?: Promise<ChatMessage[]>
  preview?: ChatMessage[]
  messages: ChatMessage[]
  beforeCursor: string | null
  title?: string | null
  threadId?: string | null
  loaded: boolean
  touchedAt: number
  buffered: ChatAction[]
  paginationGeneration: number
  supersededTurnIds: Set<string>
  settledInputs: Map<string, ChatAction>
  hydrationMessages?: ChatMessage[]
  pending?: Promise<RuntimeTranscriptResponse | null>
  older?: Promise<void>
}

export function useMobileTranscript(
  reader: Pick<RuntimeApi, 'getTranscript'>,
  currentAddress: RefObject<RuntimeTaskAddress | null>,
  onError: (
    error: string,
    address: RuntimeTaskAddress,
    page?: 'older' | 'revoked',
    retry?: () => Promise<unknown>
  ) => void,
  observeRead?: (
    address: RuntimeTaskAddress,
    page?: 'older'
  ) => (response: RuntimeTranscriptResponse) => void,
  cache?: Pick<RuntimeSessionCache, 'preview' | 'revokeDevices'>
) {
  const entries = useRef(new Map<string, ConversationSnapshot>())
  const messagesRef = useRef<ChatMessage[]>([])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loading, setLoading] = useState(false)
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [beforeCursor, setBeforeCursor] = useState<string | null>(null)
  const [loadingMoreMessagesBefore, setLoadingMoreMessagesBefore] = useState(false)
  const readRevision = useRef(0)

  useEffect(() => {
    recordMobileDiagnostic('[MobileTranscript] View', {
      messages: messages.length,
      loading,
      hasMore: Boolean(beforeCursor),
    })
  }, [messages.length, loading, beforeCursor])

  const entryFor = useCallback((address: RuntimeTaskAddress): ConversationSnapshot => {
    const key = runtimeTaskKey(address)
    let entry = entries.current.get(key)
    if (!entry) {
      entry = {
        deviceId: address.deviceId,
        messages: [],
        beforeCursor: null,
        loaded: false,
        touchedAt: Date.now(),
        buffered: [],
        paginationGeneration: 0,
        supersededTurnIds: new Set(),
        settledInputs: new Map(),
      }
      entries.current.set(key, entry)
      while (entries.current.size > MAX_CONVERSATIONS) {
        const oldest = entries.current.keys().next().value
        if (oldest === undefined) break
        entries.current.delete(oldest)
      }
    }
    return entry
  }, [])

  const publish = useCallback(
    (address: RuntimeTaskAddress, entry: ConversationSnapshot) => {
      const key = runtimeTaskKey(address)
      if (entries.current.get(key) !== entry) return
      if (!currentAddress.current || runtimeTaskKey(currentAddress.current) !== key) return
      messagesRef.current = entry.messages
      // Keep the preview outside the reducer, cursor, pending inputs and send state.
      setMessages(
        entry.preview && entry.messages.length
          ? uniqueMessages(entry.preview, entry.messages)
          : (entry.preview ?? entry.messages)
      )
      setHistoryLoaded(entry.loaded)
      setBeforeCursor(entry.beforeCursor)
      setLoadingMoreMessagesBefore(Boolean(entry.older))
    },
    [currentAddress]
  )

  const reset = useCallback(() => {
    messagesRef.current = []
    setMessages([])
    setLoading(false)
    setHistoryLoaded(false)
    setBeforeCursor(null)
    setLoadingMoreMessagesBefore(false)
  }, [])

  // The composer retains the draft. Retire only the optimistic transcript
  // owned by this attempt, never a later conversation or a persisted preview.
  const discardDraft = useCallback(
    (messageId: string, provisional: RuntimeTaskAddress | null) => {
      if (provisional) {
        const key = runtimeTaskKey(provisional)
        const entry = entries.current.get(key)
        if (entry && !entry.loaded && entry.messages[0]?.id === messageId)
          entries.current.delete(key)
      }
      if (!currentAddress.current && messagesRef.current[0]?.id === messageId) reset()
    },
    [currentAddress, reset]
  )

  const inventory = useRef(new Set<string>())
  const disabled = useRef(new Set<string>())
  const revokeDevices = useCallback(
    (removed: Set<string>, accountChanged = false) => {
      if (!removed.size) return
      for (const [key, entry] of entries.current) {
        if (removed.has(entry.deviceId)) entries.current.delete(key)
      }
      if (!accountChanged) cache?.revokeDevices(removed)
      if (currentAddress.current && removed.has(currentAddress.current.deviceId)) reset()
    },
    [cache, currentAddress, reset]
  )

  const discardPreview = useCallback(
    (address: RuntimeTaskAddress, entry: ConversationSnapshot, cause: unknown) => {
      if (cause instanceof MobileTransportError) return
      entry.previewRead = undefined
      if (accessDenied(cause)) {
        // Personal desktop consent covers all tasks. Project grants are independent.
        if (!address.projectSession && !address.issueExecution) {
          revokeDevices(new Set([address.deviceId]))
          return
        }
        void entry.store?.write([])
        const key = runtimeTaskKey(address)
        entries.current.delete(key)
        if (currentAddress.current && runtimeTaskKey(currentAddress.current) === key) {
          reset()
        }
        return
      }
      if (!entry.loaded) void entry.store?.write([])
      if (entry.preview) {
        entry.preview = undefined
        publish(address, entry)
      }
    },
    [currentAddress, publish, reset, revokeDevices]
  )

  const activate = useCallback(
    (address: RuntimeTaskAddress, options?: { adoptDraft?: boolean }) => {
      const key = runtimeTaskKey(address)
      for (const [candidate, entry] of entries.current) {
        if (
          !entry.pending &&
          !entry.older &&
          Date.now() - entry.touchedAt > IDLE_TTL_MS &&
          !entry.messages.some(
            message => message.status === 'pending' || message.status === 'streaming'
          )
        )
          entries.current.delete(candidate)
      }
      const store = options?.adoptDraft ? undefined : cache?.preview(address)
      const existing = entries.current.get(key)
      const previous = existing?.store
      if (existing && previous && previous.key !== store?.key) {
        // Creation can precede the first thread and worktree IDs in the task list.
        const thread = existing.threadId ?? previous.address.threadId
        const worktree = previous.address.worktreeId
        if (
          store &&
          store.taskKey === previous.taskKey &&
          (!thread || thread === address.threadId) &&
          (!worktree || worktree === address.worktreeId)
        ) {
          existing.previewRead = undefined
          existing.preview = undefined
          existing.store = store
          if (existing.loaded) {
            void previous.write([])
            void store.write(existing.messages)
          }
        } else entries.current.delete(key)
      }
      const entry = entryFor(address)
      if (options?.adoptDraft) entry.messages = messagesRef.current
      if (!options?.adoptDraft && !entry.store) {
        entry.store = store
        if (store && !entry.loaded && !entry.messages.length) {
          const read = store.read()
          entry.previewRead = read
          void read
            .then(preview => {
              if (
                entries.current.get(key) !== entry ||
                entry.loaded ||
                entry.messages.length ||
                entry.previewRead !== read ||
                !preview.length
              )
                return
              entry.preview = preview
              recordMobileDiagnostic('[MobileTranscript] Disk preview', {
                messages: preview.length,
              })
              publish(address, entry)
            })
            .catch(cause =>
              recordMobileDiagnosticFailure('[MobileTranscript] Cache read failed', cause)
            )
            .finally(() => {
              if (entry.previewRead === read) entry.previewRead = undefined
            })
        }
      }
      entries.current.delete(key)
      entries.current.set(key, entry)
      entry.touchedAt = Date.now()
      recordMobileDiagnostic('[MobileTranscript] Activate', {
        messages: entry.messages.length,
        loaded: entry.loaded,
        pending: Boolean(entry.pending),
      })
      publish(address, entry)
      setLoading(!entry.loaded && entry.messages.length === 0)
      return entry.title
    },
    [entryFor, cache, publish]
  )

  const fail = useCallback(
    (address: RuntimeTaskAddress, error: unknown) => {
      if (
        !currentAddress.current ||
        runtimeTaskKey(currentAddress.current) !== runtimeTaskKey(address)
      )
        return
      const entry = entries.current.get(runtimeTaskKey(address))
      if (entry) discardPreview(address, entry, error)
      setLoading(false)
      onError(error instanceof Error ? error.message : String(error), address)
    },
    [currentAddress, discardPreview, onError]
  )

  const rename = useCallback((previous: RuntimeTaskAddress, next: RuntimeTaskAddress) => {
    const previousKey = runtimeTaskKey(previous)
    const nextKey = runtimeTaskKey(next)
    if (previousKey === nextKey) return
    const entry = entries.current.get(previousKey)
    if (!entry) return
    entries.current.delete(previousKey)
    entries.current.set(nextKey, {
      ...entry,
      buffered: [],
      hydrationMessages: undefined,
      pending: undefined,
      older: undefined,
    })
  }, [])

  const dispatchToAddress = useCallback(
    (address: RuntimeTaskAddress, action: ChatAction) => {
      const entry = entryFor(address)
      if (action.type === 'stream') {
        const { subtaskId, threadId } = transcriptEventIdentity(action)
        if (subtaskId && entry.supersededTurnIds.has(subtaskId)) return
        if (threadId && entry.threadId && threadId !== entry.threadId) {
          if (entry.pending) entry.buffered.push(action)
          return
        }
      }
      const key =
        action.type === 'user-input-response'
          ? requestUserInputResponseKey(action.response)
          : action.type === 'user-input-cancelled'
            ? action.key
            : null
      if (key) entry.settledInputs.set(key, action)
      if (entry.pending) entry.buffered.push(action)
      entry.messages = chatReducer(entry.messages, action)
      if (action.type === 'stream' && action.event.name === 'response.completed' && entry.loaded)
        void entry.store?.write(entry.messages)
      for (const settled of entry.settledInputs.values())
        entry.messages = chatReducer(entry.messages, settled)
      entry.touchedAt = Date.now()
      publish(address, entry)
    },
    [entryFor, publish]
  )

  const dispatchMessages = useCallback(
    (action: ChatAction) => {
      const address = currentAddress.current
      if (address) return dispatchToAddress(address, action)
      messagesRef.current = chatReducer(messagesRef.current, action)
      setMessages(messagesRef.current)
    },
    [currentAddress, dispatchToAddress]
  )

  const readMessages = useCallback(
    (address: RuntimeTaskAddress) => entryFor(address).messages,
    [entryFor]
  )

  const reloadTranscript = useCallback(
    function readLatest(
      address: RuntimeTaskAddress,
      afterPending = false
    ): Promise<RuntimeTranscriptResponse | null> {
      const entry = entryFor(address)
      const key = runtimeTaskKey(address)
      if (!entry.store) entry.store = cache?.preview(address)
      if (entry.pending) {
        if (!afterPending) return entry.pending
        // A read started before the socket was ready cannot repair the gap on connection.
        return entry.pending
          .catch(() => null)
          .then(() => {
            const active = currentAddress.current
            if (!active || runtimeTaskKey(active) !== key || entries.current.get(key) !== entry)
              return null
            return readLatest(active)
          })
      }
      const read = ++readRevision.current
      const diagnostic = (phase: string, counts: Record<string, unknown> = {}) =>
        recordMobileDiagnostic(`[MobileTranscript] ${phase}`, () => ({
          read,
          retained: entries.current.get(runtimeTaskKey(address)) === entry,
          active: Boolean(
            currentAddress.current &&
            runtimeTaskKey(currentAddress.current) === runtimeTaskKey(address)
          ),
          messages: entry.messages.length,
          ...counts,
        }))
      diagnostic('Read started')
      if (
        currentAddress.current &&
        runtimeTaskKey(currentAddress.current) === runtimeTaskKey(address)
      )
        setLoading(!entry.loaded && entry.messages.length === 0)
      entry.buffered = []
      entry.hydrationMessages = entry.messages
      const receive = observeRead?.(address)
      const request = reader
        .getTranscript(address)
        .then(transcript => {
          diagnostic('Read received', { receivedMessages: transcript.messages.length })
          if (entries.current.get(runtimeTaskKey(address)) !== entry) return null
          receive?.(transcript)
          const changedThread = Boolean(
            entry.threadId && transcript.threadId && entry.threadId !== transcript.threadId
          )
          if (changedThread) entry.settledInputs.clear()
          for (const id of transcript.supersededTurnIds ?? []) entry.supersededTurnIds.add(id)
          const hydrated = hydrateRuntimeTranscript(
            changedThread ? [] : (entry.hydrationMessages ?? entry.messages),
            transcript,
            entry.buffered,
            entry.loaded,
            { superseded: entry.supersededTurnIds, changedThread }
          )
          entry.messages = hydrated.messages
          for (const settled of entry.settledInputs.values())
            entry.messages = chatReducer(entry.messages, settled)
          if (!entry.loaded || changedThread || hydrated.resetPagination) {
            entry.beforeCursor = transcript.beforeCursor ?? null
            entry.paginationGeneration += 1
            entry.older = undefined
          }
          entry.previewRead = undefined
          entry.preview = undefined
          entry.loaded = true
          entry.title = transcript.title
          entry.threadId = transcript.threadId ?? entry.threadId
          entry.touchedAt = Date.now()
          diagnostic('Hydrated', { buffered: entry.buffered.length })
          publish(address, entry)
          const store = entry.store
          if (store && entry.threadId && store.address.threadId !== entry.threadId) {
            void store.write([])
            entry.store = cache?.preview({ ...store.address, threadId: entry.threadId })
          }
          void entry.store?.write(entry.messages)
          return transcript
        })
        .catch(cause => {
          diagnostic('Read failed', {
            errorType: cause instanceof Error ? cause.name : typeof cause,
          })
          if (entries.current.get(runtimeTaskKey(address)) !== entry) return null
          discardPreview(address, entry, cause)
          onError(cause instanceof Error ? cause.message : String(cause), address)
          throw cause
        })
        .finally(() => {
          entry.pending = undefined
          entry.buffered = []
          entry.hydrationMessages = undefined
          if (
            entries.current.get(runtimeTaskKey(address)) === entry &&
            currentAddress.current &&
            runtimeTaskKey(currentAddress.current) === runtimeTaskKey(address)
          )
            setLoading(false)
        })
      entry.pending = request
      return request
    },
    [currentAddress, discardPreview, entryFor, observeRead, onError, cache, publish, reader]
  )

  const loadOlder = useCallback(
    async function readOlder(address: RuntimeTaskAddress): Promise<void> {
      const entry = entryFor(address)
      if (entry.older) return entry.older
      if (!entry.beforeCursor) return
      const beforeCursor = entry.beforeCursor
      const generation = entry.paginationGeneration
      const isCurrentPage = () =>
        entries.current.get(runtimeTaskKey(address)) === entry &&
        entry.paginationGeneration === generation
      const receive = observeRead?.(address, 'older')
      const request = reader
        .getTranscript(address, { beforeCursor })
        .then(transcript => {
          if (!isCurrentPage()) return
          if (entry.threadId && transcript.threadId && entry.threadId !== transcript.threadId)
            return
          receive?.(transcript)
          for (const id of transcript.supersededTurnIds ?? []) entry.supersededTurnIds.add(id)
          const superseded = entry.supersededTurnIds
          const prepend = {
            type: 'prepend' as const,
            messages: excludeSupersededMessages(transcript.messages, superseded),
          }
          entry.messages = chatReducer(
            excludeSupersededMessages(entry.messages, superseded),
            prepend
          )
          for (const settled of entry.settledInputs.values())
            entry.messages = chatReducer(entry.messages, settled)
          if (entry.hydrationMessages) {
            entry.hydrationMessages = chatReducer(
              excludeSupersededMessages(entry.hydrationMessages, superseded),
              prepend
            )
          }
          entry.beforeCursor = transcript.beforeCursor ?? null
          entry.touchedAt = Date.now()
        })
        .catch(cause => {
          if (!isCurrentPage()) return
          if (accessDenied(cause)) {
            discardPreview(address, entry, cause)
            // The old cursor was invalidated. Use the standard latest-page retry.
            onError(cause instanceof Error ? cause.message : String(cause), address, 'revoked')
            return
          }
          if (
            currentAddress.current &&
            runtimeTaskKey(currentAddress.current) === runtimeTaskKey(address)
          )
            onError(cause instanceof Error ? cause.message : String(cause), address, 'older', () =>
              readOlder(address)
            )
        })
        .finally(() => {
          if (!isCurrentPage() || entry.older !== request) return
          entry.older = undefined
          publish(address, entry)
        })
      entry.older = request
      publish(address, entry)
      return entry.older
    },
    [currentAddress, discardPreview, entryFor, observeRead, onError, publish, reader]
  )

  const loadMoreMessagesBefore = useCallback(async () => {
    const address = currentAddress.current
    if (address) await loadOlder(address)
  }, [currentAddress, loadOlder])

  const forget = useCallback(
    (address: RuntimeTaskAddress) => {
      const key = runtimeTaskKey(address)
      const entry = entries.current.get(key)
      entries.current.delete(key)
      void (entry?.store ?? cache?.preview(address))?.write([])
    },
    [cache]
  )

  const retainDevices = useCallback(
    (deviceIds: string[], known: string[] = [], accountChanged = false) => {
      const allowed = new Set(deviceIds)
      const removed = new Set<string>()
      for (const { deviceId } of entries.current.values()) {
        if (!allowed.has(deviceId)) removed.add(deviceId)
      }
      if (!accountChanged) {
        for (const id of inventory.current) if (!allowed.has(id)) removed.add(id)
        for (const id of known) if (!allowed.has(id) && !disabled.current.has(id)) removed.add(id)
      }
      disabled.current = new Set(known.filter(id => !accountChanged && !allowed.has(id)))
      inventory.current = allowed
      revokeDevices(removed, accountChanged)
    },
    [revokeDevices]
  )

  return {
    messages,
    loading,
    historyLoaded,
    beforeCursor,
    loadingMoreMessagesBefore,
    activate,
    reset,
    discardDraft,
    fail,
    rename,
    dispatchMessages,
    dispatchToAddress,
    readMessages,
    reloadTranscript,
    loadMoreMessagesBefore,
    retainDevices,
    revokeDevices,
    forget,
  }
}
