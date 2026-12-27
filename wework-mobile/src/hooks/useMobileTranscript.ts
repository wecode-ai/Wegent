import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import { chatReducer, type ChatAction } from '@/domain/chatReducer'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import {
  excludeSupersededMessages,
  hydrateRuntimeTranscript,
  transcriptEventIdentity,
} from '@/domain/runtimeTranscriptHydration'
import { requestUserInputResponseKey } from '../../../packages/chat-core/src/runtime-user-input'
import type { RuntimeApi } from '@/services/runtimeApi'
import { recordMobileDiagnostic } from '@/services/mobileDiagnostics'
import type { ChatMessage, RuntimeTaskAddress, RuntimeTranscriptResponse } from '@/types/runtime'

// Match the PC conversation cache bounds; snapshots remain in memory only.
const MAX_CONVERSATIONS = 50
const IDLE_TTL_MS = 5 * 60 * 1000

interface ConversationSnapshot {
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
  refresh?: Promise<void>
  older?: Promise<void>
}

export function useMobileTranscript(
  reader: Pick<RuntimeApi, 'getTranscript'>,
  currentAddress: RefObject<RuntimeTaskAddress | null>,
  onError: (
    error: string,
    address: RuntimeTaskAddress,
    page?: 'older',
    retry?: () => Promise<unknown>
  ) => void,
  observeRead?: (
    address: RuntimeTaskAddress,
    page?: 'older'
  ) => (response: RuntimeTranscriptResponse) => void
) {
  const entries = useRef(new Map<string, ConversationSnapshot>())
  const messagesRef = useRef<ChatMessage[]>([])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loading, setLoading] = useState(false)
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [beforeCursor, setBeforeCursor] = useState<string | null>(null)
  const [loadingMoreMessagesBefore, setLoadingMoreMessagesBefore] = useState(false)
  const [refreshingConversation, setRefreshingConversation] = useState(false)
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
      setMessages(entry.messages)
      setHistoryLoaded(entry.loaded)
      setBeforeCursor(entry.beforeCursor)
      setLoadingMoreMessagesBefore(Boolean(entry.older))
      setRefreshingConversation(Boolean(entry.refresh))
    },
    [currentAddress]
  )

  const activate = useCallback(
    (address: RuntimeTaskAddress, options?: { adoptDraft?: boolean }) => {
      const key = runtimeTaskKey(address)
      for (const [candidate, entry] of entries.current) {
        const running = entry.messages.some(message =>
          ['pending', 'streaming'].includes(message.status)
        )
        if (
          !entry.pending &&
          !entry.older &&
          !running &&
          Date.now() - entry.touchedAt > IDLE_TTL_MS
        )
          entries.current.delete(candidate)
      }
      const entry = entryFor(address)
      if (options?.adoptDraft) entry.messages = messagesRef.current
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
    [entryFor, publish]
  )

  const reset = useCallback(() => {
    messagesRef.current = []
    setMessages([])
    setLoading(false)
    setHistoryLoaded(false)
    setBeforeCursor(null)
    setLoadingMoreMessagesBefore(false)
    setRefreshingConversation(false)
  }, [])

  const fail = useCallback(
    (address: RuntimeTaskAddress, error: string) => {
      if (
        !currentAddress.current ||
        runtimeTaskKey(currentAddress.current) !== runtimeTaskKey(address)
      )
        return
      setLoading(false)
      onError(error, address)
    },
    [currentAddress, onError]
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
      refresh: undefined,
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
      options: { afterPending?: boolean; refresh?: boolean } = {}
    ): Promise<RuntimeTranscriptResponse | null> {
      const entry = entryFor(address)
      const key = runtimeTaskKey(address)
      if (entry.pending) {
        if (!options.afterPending && !options.refresh) return entry.pending
        // An earlier snapshot cannot cover a reconnect gap or an explicit refresh.
        return entry.pending
          .catch(() => null)
          .then(() => {
            const active = currentAddress.current
            if (!active || runtimeTaskKey(active) !== key || entries.current.get(key) !== entry)
              return null
            return readLatest(active, { refresh: options.refresh })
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
      const latest = options.refresh
        ? reader.getTranscript(address, { refresh: true })
        : reader.getTranscript(address)
      const request = latest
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
          entry.loaded = true
          entry.title = transcript.title
          entry.threadId = transcript.threadId ?? entry.threadId
          entry.touchedAt = Date.now()
          diagnostic('Hydrated', { buffered: entry.buffered.length })
          publish(address, entry)
          return transcript
        })
        .catch(cause => {
          diagnostic('Read failed', {
            errorType: cause instanceof Error ? cause.name : typeof cause,
          })
          if (entries.current.get(runtimeTaskKey(address)) !== entry) return null
          const error = cause instanceof Error ? cause.message : String(cause)
          if (options.refresh)
            onError(error, address, undefined, () => readLatest(address, options))
          else onError(error, address)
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
    [currentAddress, entryFor, observeRead, onError, publish, reader]
  )

  const refreshConversation = useCallback(() => {
    const address = currentAddress.current
    if (!address) return Promise.resolve()
    const entry = entryFor(address)
    if (entry.refresh) return entry.refresh
    // The read owner has recorded any failure and its scoped retry.
    const finish = () => {
      entry.refresh = undefined
      publish(address, entry)
    }
    entry.refresh = reloadTranscript(address, { refresh: true }).then(finish, finish)
    publish(address, entry)
    return entry.refresh
  }, [currentAddress, entryFor, publish, reloadTranscript])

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
          if (
            isCurrentPage() &&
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
    [currentAddress, entryFor, observeRead, onError, publish, reader]
  )

  const loadMoreMessagesBefore = useCallback(async () => {
    const address = currentAddress.current
    if (address) await loadOlder(address)
  }, [currentAddress, loadOlder])

  const retainDevices = useCallback((deviceIds: string[]) => {
    const allowed = new Set(deviceIds)
    for (const key of entries.current.keys()) {
      const [deviceId] = JSON.parse(key) as [string, string]
      if (!allowed.has(deviceId)) entries.current.delete(key)
    }
  }, [])

  return {
    messages,
    loading,
    historyLoaded,
    beforeCursor,
    loadingMoreMessagesBefore,
    activate,
    reset,
    fail,
    rename,
    dispatchMessages,
    dispatchToAddress,
    readMessages,
    reloadTranscript,
    refreshingConversation,
    refreshConversation,
    loadMoreMessagesBefore,
    retainDevices,
  }
}
