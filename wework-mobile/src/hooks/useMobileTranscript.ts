import { restoredPages } from './transcriptPresentation'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import { chatReducer, type ChatAction } from '@/domain/chatReducer'
import { runtimeAddressThreadId } from '@/domain/conversationActions'
import { hasActiveMessage } from '@/domain/messageActivity'
import {
  record,
  transcriptEventIdentity,
  transcriptEventRoute,
  type TranscriptEventScope,
} from '@/domain/mobileMessageFields'
import { userMessageIndices } from '@/domain/editableGuidance'
import type { CaptureReceipt } from '@/domain/followUpQueue'
import { inputOwners, resolveMobileUserInput } from '@/domain/requestUserInput'
import { confirmedSegmentOpening, cursorTargetsSession } from '@/domain/mobileSessionCursor'
import {
  admitTranscriptPage,
  isTurnStart,
  matchTurnOpening,
  olderTranscriptPage,
  recordLiveOpening,
  recordPageOpenings,
} from '@/domain/runtimeTranscript'
import { createPreviewOverlay, MAX_PREVIEW_MESSAGES } from '@/domain/transcriptRows'
import {
  excludeSupersededMessages,
  hydrateRuntimeTranscript,
  withdrawHistory,
} from '@/domain/runtimeTranscriptHydration'
import { requestUserInputResponseKey } from '../../../packages/chat-core/src/runtime-user-input'
import { MobileTransportError } from '@/services/mobileAbort'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { RuntimeSessionCache } from '@/services/runtimeSessionCache'
import { recordMobileDiagnostic, recordMobileDiagnosticFailure } from '@/services/mobileDiagnostics'
import type { ChatMessage, RuntimeTaskAddress, RuntimeTranscriptResponse } from '@/types/runtime'
import { runtimeTranscriptKey as runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'

import {
  type ConversationSnapshot,
  createSnapshot,
  acceptsReceipt,
  admitOpeningPrompt,
  beginRecovery,
  changeReceiptOwner,
  closeSegment,
  confirmedDelivery,
  parentReadAddress,
  removeSnapshot,
  retirePagination,
} from './mobileTranscriptSnapshot'

// The PC bounds apply to live snapshots. Disk previews are presentation-only.
const MAX_CONVERSATIONS = 50
const IDLE_TTL_MS = 5 * 60 * 1000

function previewAddress(address: RuntimeTaskAddress, confirmedThread?: string | null) {
  const threadId = runtimeAddressThreadId(address) ?? confirmedThread
  return threadId && threadId !== address.threadId ? { ...address, threadId } : address
}

function invalidHistoryCursor(cause: unknown) {
  // Native RPC preserves the code. HTTP transcript packets carry only the detail.
  return (
    record(cause).code === 'history_cursor_invalid' ||
    (cause instanceof Error &&
      cause.message === 'Session cursor does not belong to this conversation')
  )
}

function pruningChange(entry: ConversationSnapshot, page: RuntimeTranscriptResponse) {
  const through = entry.edges?.historyPrunedThrough
  const next = page.historyPrunedThrough
  if (through != null && (next == null || next < through)) return 'stale'
  if (next != null && next !== through) return 'advanced'
}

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

// A denied read identifies its own retry target. The active page can be a different task.
export type TranscriptRevocation = RuntimeTaskAddress | 'remote' | 'removed'

export function useMobileTranscript(
  reader: Pick<RuntimeApi, 'getTranscript'>,
  currentAddress: RefObject<RuntimeTaskAddress | null>,
  onError: (
    error: string,
    address: RuntimeTaskAddress,
    page?: 'older' | 'revoked',
    retry?: () => Promise<unknown>
  ) => void | (() => void),
  observeRead?: (
    address: RuntimeTaskAddress,
    page?: 'older'
  ) => (response: RuntimeTranscriptResponse) => void,
  cache?: Pick<RuntimeSessionCache, 'preview' | 'revokeDevices'>,
  onRevoked?: (active: RuntimeTaskAddress, source: TranscriptRevocation) => void
) {
  const entries = useRef(new Map<string, ConversationSnapshot>())
  const messagesRef = useRef<ChatMessage[]>([])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loading, setLoading] = useState(false)
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [beforeCursor, setBeforeCursor] = useState<string | null>(null)
  const [historyPrunedThrough, setHistoryPrunedThrough] = useState<number | null>(null)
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
      entry = createSnapshot(address)
      entries.current.set(key, entry)
      while (entries.current.size > MAX_CONVERSATIONS) {
        const oldest = entries.current.keys().next().value
        if (oldest === undefined) break
        removeSnapshot(entries.current, oldest)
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
      inputOwners.set(entry.messages, entry.receiptOwner)
      // Keep the preview outside the reducer, cursor, pending inputs and send state.
      setMessages(entry.previewOverlay?.rows(entry.messages) ?? entry.messages)
      setHistoryLoaded(entry.loaded)
      setBeforeCursor(entry.beforeCursor)
      setHistoryPrunedThrough(entry.edges?.historyPrunedThrough ?? null)
      setLoadingMoreMessagesBefore(Boolean(entry.older))
      setRefreshingConversation(Boolean(entry.refresh))
    },
    [currentAddress]
  )

  const reset = useCallback(() => {
    messagesRef.current = []
    setMessages([])
    setLoading(false)
    setHistoryLoaded(false)
    setBeforeCursor(null)
    setHistoryPrunedThrough(null)
    setLoadingMoreMessagesBefore(false)
    setRefreshingConversation(false)
  }, [])

  // The composer retains the draft. Retire only the optimistic transcript
  // owned by this attempt, never a later conversation or a persisted preview.
  const discardDraft = useCallback(
    (messageId: string, provisional: RuntimeTaskAddress | null) => {
      if (provisional) {
        const key = runtimeTaskKey(provisional)
        const entry = entries.current.get(key)
        if (entry && !entry.loaded && entry.messages[0]?.id === messageId)
          removeSnapshot(entries.current, key)
      }
      if (!currentAddress.current && messagesRef.current[0]?.id === messageId) reset()
    },
    [currentAddress, reset]
  )

  const inventory = useRef(new Set<string>())
  const disabled = useRef(new Set<string>())
  const revokeDevices = useCallback(
    (removed: Set<string>, source: TranscriptRevocation | 'account' = 'remote') => {
      if (!removed.size) return
      for (const [key, entry] of entries.current) {
        if (removed.has(entry.deviceId)) removeSnapshot(entries.current, key)
      }
      const active = currentAddress.current
      if (active && removed.has(active.deviceId)) {
        onRevoked?.(active, source === 'account' ? 'removed' : source)
        reset()
      }
      if (source !== 'account') cache?.revokeDevices(removed)
    },
    [cache, currentAddress, onRevoked, reset]
  )

  const failRead = useCallback(
    (
      address: RuntimeTaskAddress,
      entry: ConversationSnapshot | undefined,
      cause: unknown,
      retry?: () => Promise<unknown>
    ) => {
      const error = cause instanceof Error ? cause.message : String(cause)
      if (accessDenied(cause)) {
        // Personal desktop consent covers all tasks. Project grants are independent.
        if (!address.projectSession && !address.issueExecution) {
          revokeDevices(new Set([address.deviceId]), address)
        } else {
          void entry?.store?.write([])
          const key = runtimeTaskKey(address)
          removeSnapshot(entries.current, key)
          if (currentAddress.current && runtimeTaskKey(currentAddress.current) === key) {
            onRevoked?.(currentAddress.current, address)
            reset()
          }
        }
        // A cleared page has no valid pagination cursor, even on a latest-page denial.
        onError(error, address, 'revoked')
        return
      }
      if (retry && entry)
        entry.clearRefreshFailure = onError(error, address, undefined, retry) || undefined
      else onError(error, address)
      if (!entry || cause instanceof MobileTransportError) return
      entry.previewRead = undefined
      if (!entry.loaded) void entry.store?.write([])
      if (entry.previewOverlay) {
        entry.previewOverlay = undefined
        publish(address, entry)
      }
    },
    [currentAddress, onError, onRevoked, publish, reset, revokeDevices]
  )

  const activate = useCallback(
    (
      address: RuntimeTaskAddress,
      options?: { adoptDraft?: boolean; createdFrom?: RuntimeTaskAddress; resubscribing?: boolean }
    ) => {
      const key = runtimeTaskKey(address)
      for (const [candidate, entry] of entries.current) {
        if (
          !entry.pending &&
          !entry.older &&
          Date.now() - entry.touchedAt > IDLE_TTL_MS &&
          !hasActiveMessage(entry.messages)
        )
          removeSnapshot(entries.current, candidate)
      }
      // A new send cannot inherit an old task's history, cursor or in-flight reads.
      if (options?.adoptDraft) removeSnapshot(entries.current, key)
      const existing = entries.current.get(key)
      const createdFrom = options?.createdFrom
      const requested = options?.adoptDraft
        ? undefined
        : cache?.preview(previewAddress(address, createdFrom && existing?.threadId))
      const previous = existing?.store
      // A list item can lag the parent read or a verified session rotation.
      // Reuse only the selector that was resolved, or an unbound item in the same scope.
      const store =
        !createdFrom &&
        requested &&
        previous &&
        existing.threadId &&
        previous.address.threadId === existing.threadId &&
        requested.taskKey === previous.taskKey &&
        requested.address.worktreeId === previous.address.worktreeId &&
        (!requested.address.threadId || requested.key === existing.listedPreviewKey)
          ? previous
          : requested
      if (existing && previous && previous.key !== store?.key) {
        // Only the original create receipt can resolve a provisional workspace or task ID.
        // Compare the original scoped key so an account change cannot migrate a preview.
        const thread = existing.threadId ?? previous.address.threadId
        const worktree = previous.address.worktreeId
        if (
          store &&
          (store.taskKey === previous.taskKey ||
            (createdFrom &&
              cache?.preview(previewAddress(createdFrom))?.taskKey === previous.taskKey)) &&
          (!thread || thread === store.address.threadId) &&
          (!worktree || worktree === address.worktreeId)
        ) {
          existing.previewRead = undefined
          existing.previewOverlay = undefined
          existing.store = store
          if (existing.loaded) void previous.write([])
        } else removeSnapshot(entries.current, key)
      }
      const entry = entryFor(address)
      // Several native sessions can rotate before the list refreshes its selector.
      if (requested?.address.threadId || store !== previous) entry.listedPreviewKey = requested?.key
      // Returning after an unsubscribe can miss a withdrawal even if the
      // original page failed or is still in flight. Reopening in place cannot.
      if (entry === existing && options?.resubscribing) beginRecovery(entry)
      if (entry.loaded && (createdFrom || (previous && previous.key !== store?.key)))
        void store?.write(entry.messages)
      if (options?.adoptDraft) {
        entry.messages = messagesRef.current
      }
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
              entry.previewOverlay = createPreviewOverlay(preview)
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
      if (entry?.recovering) {
        entry.hydrationMessages = undefined
        entry.buffered = []
      }
      failRead(address, entry, error)
      setLoading(false)
    },
    [currentAddress, failRead]
  )

  const rename = useCallback((previous: RuntimeTaskAddress, next: RuntimeTaskAddress) => {
    const previousKey = runtimeTaskKey(previous)
    const nextKey = runtimeTaskKey(next)
    if (previousKey === nextKey) return
    const entry = entries.current.get(previousKey)
    if (!entry) return
    removeSnapshot(entries.current, previousKey)
    removeSnapshot(entries.current, nextKey)
    entries.current.set(nextKey, {
      ...entry,
      buffered: [],
      hydrationMessages: undefined,
      pending: undefined,
      refresh: undefined,
      older: undefined,
    })
  }, [])

  const readEventScope = useCallback(
    (address: RuntimeTaskAddress): TranscriptEventScope | undefined =>
      entries.current.get(runtimeTaskKey(address)),
    []
  )

  const bindThread = useCallback(
    (entry: ConversationSnapshot, threadId?: string | null) => {
      if (!threadId) return
      entry.threadId = threadId
      const store = entry.store
      if (store && store.address.threadId !== threadId) {
        void store.write([], { pruned: true })
        entry.previewRead = undefined
        entry.store = cache?.preview({ ...store.address, threadId })
      }
    },
    [cache]
  )

  const dispatchToAddress = useCallback(
    (address: RuntimeTaskAddress, action: ChatAction) => {
      const entry = entryFor(address)
      if (action.type === 'stream') {
        const identity = transcriptEventIdentity(action.event.payload)
        const route = transcriptEventRoute(identity, address, entry)
        if (route === 'discard') return
        if (
          route === 'other-thread' ||
          (identity &&
            matchTurnOpening(action.event, identity, entry.turnClients, entry.openingReceipt) ===
              'mismatch')
        ) {
          // The pending page may already belong to the next native session.
          if (entry.hydrationMessages) entry.buffered.push(action)
          return
        }
        if (identity?.threadId) {
          const current = entry.threadId ?? runtimeAddressThreadId(address)
          // The route verifies rotations. Only a task-scoped start can bind a new address.
          if (current && current !== identity.threadId) {
            closeSegment(entry, current, identity)
            bindThread(entry, identity.threadId)
          } else if (!current && identity.taskId === address.taskId && isTurnStart(action.event))
            bindThread(entry, identity.threadId)
          if (identity.clientUserMessageId) {
            recordLiveOpening(entry.turnClients, action.event, identity, entry.threadId ?? current)
            admitOpeningPrompt(entry, identity)
          }
        }
      }
      if (action.type === 'user-input-response') {
        const key = requestUserInputResponseKey(action.response)
        if (key) entry.settledInputs.set(key, action.response)
      } else if (action.type === 'user-input-cancelled') {
        entry.settledInputs.set(action.key, 'cancelled')
      }
      if (entry.hydrationMessages) entry.buffered.push(action)
      entry.messages = chatReducer(entry.messages, action, entry.settledInputs)
      if (action.type === 'stream' && action.event.name === 'response.completed' && entry.loaded)
        void entry.store?.write(entry.messages)
      entry.touchedAt = Date.now()
      publish(address, entry)
    },
    [bindThread, entryFor, publish]
  )

  // Retain the original thread generation, not the whole conversation. A task
  // can change threads and even return to the original ID while a send is in flight.
  const captureReceipt = useCallback<CaptureReceipt>(
    (address: RuntimeTaskAddress) => {
      const key = runtimeTaskKey(address)
      const owner = entries.current.get(key)?.receiptOwner
      return action => {
        if (!owner) return false
        const current = entries.current.get(key)
        if (action.type === 'confirm-delivery') {
          const { id, guidance, subtaskId, attachments } = action
          if (!current || !acceptsReceipt(current, owner, guidance ? undefined : id)) return false
          const applied = confirmedDelivery(current.messages, id, guidance, subtaskId)
          if (!applied) return false
          if (guidance && attachments?.length && !applied.attachments?.length)
            dispatchToAddress(address, { type: 'follow-up', message: { ...applied, attachments } })
          return true
        }
        const followUp =
          action.type === 'follow-up' && !action.correction && !action.message.runtimeGuidance
            ? action.message
            : undefined
        const client = action.type === 'user-delivered' ? action.id : followUp?.id
        if (!acceptsReceipt(current, owner, client)) {
          // The HTTP acknowledgement can arrive between the segment change
          // and the native client ID. Keep it hidden until that ID matches.
          const opening = current?.openingReceipt
          if (client && opening?.owner === owner && opening.turn && !opening.client) {
            const prompt = followUp ?? opening.prompts.get(client)
            if (prompt)
              opening.prompts = opening.prompts.with(
                client,
                { ...prompt, pendingDelivery: false },
                true
              )
          }
          return false
        }
        dispatchToAddress(address, action)
        return true
      }
    },
    [dispatchToAddress]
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

  const stageUserMessage = useCallback(
    (action: Extract<ChatAction, { type: 'optimistic-user' }>) => {
      const address = currentAddress.current
      if (!address) {
        dispatchMessages(action)
        return
      }
      const key = runtimeTaskKey(address)
      const entry = entryFor(address)
      const owner = entry.receiptOwner
      const retained = () => acceptsReceipt(entries.current.get(key), owner, action.id)
      const receive = captureReceipt(address)
      const previous = entry.messages
      const bufferedIndex = entry.buffered.length
      dispatchToAddress(address, action)
      const optimistic = entry.messages
      const withoutDraft = (messages: ChatMessage[]) => {
        if (messages === optimistic) return previous
        const index = userMessageIndices.get(messages)?.position(action.id)
        if (index === undefined) return messages
        const row = messages[index]
        if (
          row?.role !== 'user' ||
          row.id !== action.id ||
          !row.pendingDelivery ||
          row.turnId ||
          row.subtaskId
        )
          return messages
        const next = messages.slice()
        next.splice(index, 1)
        return resolveMobileUserInput(next)
      }
      const reject = () => {
        if (!retained()) {
          const opening = entries.current.get(key)?.openingReceipt
          if (opening?.owner === owner) opening.prompts = opening.prompts.without(action.id)
          return
        }
        const next = withoutDraft(entry.messages)
        if (next === entry.messages) return
        entry.messages = next
        // A read started before the send replays the action. A later read saved the row.
        if (entry.buffered[bufferedIndex] === action) entry.buffered.splice(bufferedIndex, 1)
        else if (entry.hydrationMessages)
          entry.hydrationMessages = withoutDraft(entry.hydrationMessages)
        publish(address, entry)
      }
      const accept = () => receive({ type: 'user-delivered', id: action.id })
      return { address, retained, reject, accept }
    },
    [captureReceipt, currentAddress, dispatchMessages, dispatchToAddress, entryFor, publish]
  )

  const readMessages = useCallback(
    (address: RuntimeTaskAddress) => entries.current.get(runtimeTaskKey(address))?.messages ?? [],
    []
  )

  const reloadTranscript = useCallback(
    function readLatest(
      address: RuntimeTaskAddress,
      reason: 'terminal' | 'manual' | 'refresh' | 'subscribe' | 'reconnect' = 'refresh',
      forceRefresh = false
    ): Promise<RuntimeTranscriptResponse | null> {
      const entry = entryFor(address)
      const key = runtimeTaskKey(address)
      if (!entry.store) entry.store = cache?.preview(previewAddress(address))
      const previousSegment = entry.pending && entry.pending.owner !== entry.receiptOwner
      if (reason === 'reconnect' || (previousSegment && !entry.recovering)) beginRecovery(entry)
      const buffered = entry.buffered
      if (entry.pending) {
        const pending = entry.pending
        if (reason === 'terminal') pending.terminalOwner = entry.receiptOwner
        else if (reason === 'manual') pending.refreshOwner = entry.receiptOwner
        else if (!previousSegment && (!entry.recovering || reason === 'refresh'))
          return pending.request
        // A pull and a reconnect behind the same read share one fresh page.
        return pending.request
          .catch(() => null)
          .then(page => {
            if (reason === 'terminal' && !page) return null
            const active = currentAddress.current
            const terminal = pending.terminalOwner === entry.receiptOwner
            const manual = pending.refreshOwner === entry.receiptOwner
            if (
              !active ||
              runtimeTaskKey(active) !== key ||
              entries.current.get(key) !== entry ||
              (reason === 'terminal'
                ? !terminal
                : reason === 'manual'
                  ? !manual
                  : buffered !== entry.buffered)
            )
              return null
            return (
              entry.pending?.request ??
              readLatest(active, terminal ? 'terminal' : manual ? 'manual' : 'refresh', manual)
            )
          })
      }
      const recovering = entry.recovering
      entry.recovering = false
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
      entry.hydrationMessages ??= entry.messages
      const receive = observeRead?.(address)
      const { threadId: requestedThread, receiptOwner: owner } = entry
      const invalidCursor = entry.edges?.invalidCursor
      const target = parentReadAddress(address, entry)
      const latest =
        reason === 'manual' || forceRefresh
          ? reader.getTranscript(target, { refresh: true })
          : reader.getTranscript(target)
      const request = latest
        .then(transcript => {
          diagnostic('Read received', { receivedMessages: transcript.messages.length })
          if (entries.current.get(key) !== entry || entry.buffered !== buffered) return null
          if (requestedThread !== entry.threadId && transcript.threadId !== entry.threadId)
            return null
          const pruning = pruningChange(entry, transcript)
          if (pruning === 'stale') return null
          // A concurrent expired cursor must not discard proof of a newer cleanup.
          const retired = !invalidCursor && entry.edges?.invalidCursor
          if (
            retired &&
            (pruning !== 'advanced' ||
              transcript.taskId !== address.taskId ||
              transcript.threadId !== entry.threadId ||
              transcript.beforeCursor === retired)
          )
            return null
          // The terminal read hydrates final messages. Its cached running flag can lag the event.
          if (reason !== 'terminal' || !transcript.running) receive?.(transcript)
          else receive?.({ ...transcript, running: undefined })
          entry.clearRefreshFailure = undefined
          const previousThread = entry.threadId ?? runtimeAddressThreadId(address)
          const changedThread = Boolean(
            previousThread && transcript.threadId && previousThread !== transcript.threadId
          )
          const opening =
            transcript.taskId === address.taskId &&
            (changedThread || (entry.openingReceipt && !entry.openingReceipt.client))
              ? confirmedSegmentOpening(
                  transcript,
                  changedThread ? previousThread : entry.openingReceipt?.previousThreadId
                )
              : undefined
          if (changedThread) {
            changeReceiptOwner(entry, opening)
            entry.supersededTurnIds.clear()
            entry.segmentReplacements = undefined
          }
          const previous = changedThread ? [] : (entry.hydrationMessages ?? entry.messages)
          const hydrated = hydrateRuntimeTranscript(
            previous,
            admitTranscriptPage(transcript, entry),
            buffered,
            entry.loaded,
            {
              inFlightMessages:
                !changedThread &&
                owner === entry.receiptOwner &&
                buffered.length &&
                entry.messages !== previous
                  ? entry.messages
                  : undefined,
              superseded: entry.supersededTurnIds,
              changedThread,
              previousThreadId: previousThread,
              openingReceipt: entry.openingReceipt,
              turnClients: entry.turnClients,
              settledInputs: entry.settledInputs,
              recovering,
              edges: entry.edges,
              beforeCursor: entry.beforeCursor,
              readingOlder: !!entry.older,
            }
          )
          const firstPage = !entry.edges
          for (const id of hydrated.replaced ?? []) {
            entry.segmentReplacements ??= new Set()
            entry.segmentReplacements.add(id)
            entry.turnClients.retire(id)
          }
          entry.messages = hydrated.messages
          restoredPages.add(entry.messages)
          entry.edges = hydrated.edges
          const reachedStart = transcript.hasMoreBefore === false && !transcript.beforeCursor
          const reset = firstPage || changedThread || hydrated.resetPagination || reachedStart
          if (reset) {
            entry.edges.oldest = hydrated.firstTurn
            entry.edges.olderChildren = undefined
            entry.beforeCursor = transcript.beforeCursor ?? null
          } else if (hydrated.rewind) {
            entry.edges.oldest = hydrated.rewind.oldest
            entry.beforeCursor = hydrated.rewind.cursor
          }
          if (reset || hydrated.rewind) {
            entry.edges.closed = undefined
            if (!reset && entry.older && hydrated.suspended)
              entry.older.suspended = hydrated.suspended
            else retirePagination(entry)
          }
          entry.previewRead = undefined
          entry.previewOverlay = undefined
          entry.loaded = true
          entry.title = transcript.title
          bindThread(entry, transcript.threadId)
          if (opening) admitOpeningPrompt(entry, opening, true)
          entry.touchedAt = Date.now()
          diagnostic('Hydrated', { buffered: entry.buffered.length })
          publish(address, entry)
          void entry.store?.write(entry.messages, { pruned: pruning === 'advanced' })
          return transcript
        })
        .catch(cause => {
          diagnostic('Read failed', {
            errorType: cause instanceof Error ? cause.name : typeof cause,
          })
          const rotated = owner !== entry.receiptOwner && requestedThread !== entry.threadId
          if (
            entries.current.get(key) !== entry ||
            ((entry.buffered !== buffered || rotated) && !accessDenied(cause))
          )
            return null
          if (recovering) entry.recovering = true
          const retry =
            reason === 'manual'
              ? () =>
                  entries.current.get(key) === entry && entry.receiptOwner === owner
                    ? readLatest(address, 'manual')
                    : Promise.resolve(null)
              : undefined
          failRead(address, entry, cause, retry)
          throw cause
        })
        .finally(() => {
          entry.pending = undefined
          if (entry.buffered !== buffered) return
          entry.buffered = []
          entry.hydrationMessages = undefined
          if (
            entries.current.get(runtimeTaskKey(address)) === entry &&
            currentAddress.current &&
            runtimeTaskKey(currentAddress.current) === runtimeTaskKey(address)
          )
            setLoading(false)
        })
      entry.pending = { owner, request }
      return request
    },
    [currentAddress, failRead, entryFor, observeRead, bindThread, cache, publish, reader]
  )

  const refreshConversation = useCallback(() => {
    const address = currentAddress.current
    if (!address) return Promise.resolve()
    const entry = entries.current.get(runtimeTaskKey(address))
    if (!entry) return Promise.resolve()
    if (entry.refresh) return entry.refresh
    // The read owner has recorded any failure and its scoped retry.
    const finish = () => {
      entry.refresh = undefined
      publish(address, entry)
    }
    entry.refresh = reloadTranscript(address, 'manual').then(finish, finish)
    publish(address, entry)
    return entry.refresh
  }, [currentAddress, publish, reloadTranscript])

  const loadOlder = useCallback(
    async function readOlder(address: RuntimeTaskAddress): Promise<void> {
      const entry = entryFor(address)
      if (entry.older) return entry.older.request
      if (!entry.beforeCursor) return
      const beforeCursor = entry.beforeCursor
      const generation = entry.paginationGeneration
      const isCurrentPage = () =>
        entries.current.get(runtimeTaskKey(address)) === entry &&
        entry.paginationGeneration === generation
      const receive = observeRead?.(address, 'older')
      const request = reader
        .getTranscript(parentReadAddress(address, entry), { beforeCursor })
        .then(transcript => {
          if (!isCurrentPage()) return
          if (entry.threadId && transcript.threadId && entry.threadId !== transcript.threadId)
            return
          const pruning = pruningChange(entry, transcript)
          if (pruning === 'stale') return
          const suspended = entry.older?.suspended
          if (
            suspended &&
            (!entry.edges ||
              transcript.taskId !== address.taskId ||
              transcript.threadId !== entry.threadId ||
              !('sessionThreadId' in transcript) ||
              typeof transcript.sessionThreadId !== 'string' ||
              transcript.sessionThreadId === transcript.threadId ||
              !cursorTargetsSession(address.taskId, beforeCursor, transcript.sessionThreadId))
          )
            return
          receive?.(transcript)
          entry.clearOlderFailure = undefined
          const superseded = entry.supersededTurnIds
          const previousSize = superseded.size
          const affectsPreview = suspended && entry.messages.length < MAX_PREVIEW_MESSAGES
          const admitted = admitTranscriptPage(transcript, entry)
          const page = olderTranscriptPage(
            admitted,
            suspended && entry.edges
              ? { ...entry.edges, closed: suspended.closed, oldest: suspended.oldest }
              : entry.edges,
            superseded,
            beforeCursor,
            entry.hydrationMessages || suspended ? undefined : entry.messages
          )
          if (page.next) entry.messages = page.next
          else {
            const prepend = {
              type: 'prepend' as const,
              messages: excludeSupersededMessages(page.messages, superseded),
              boundary: page.boundary,
              restoredHistory: suspended?.rows.length
                ? superseded.size
                  ? withdrawHistory(suspended.rows, superseded)
                  : suspended.rows
                : undefined,
              superseded,
            }
            const prependHistory = (rows: ChatMessage[]) => {
              if (superseded.size !== previousSize) rows = withdrawHistory(rows, superseded)
              return chatReducer(rows, prepend, entry.settledInputs)
            }
            entry.messages = prependHistory(entry.messages)
            if (entry.hydrationMessages) {
              entry.hydrationMessages = prependHistory(entry.hydrationMessages)
            }
          }
          recordPageOpenings(entry.turnClients, admitted, superseded, 'older')
          entry.edges = page.edges
          entry.beforeCursor = transcript.beforeCursor ?? null
          entry.touchedAt = Date.now()
          if (
            pruning === 'advanced' ||
            affectsPreview ||
            (suspended && superseded.size !== previousSize)
          )
            void entry.store?.write(entry.messages, { pruned: pruning === 'advanced' })
        })
        .catch(cause => {
          if (!isCurrentPage()) return
          if (accessDenied(cause)) {
            failRead(address, entry, cause)
            return
          }
          const expired = invalidHistoryCursor(cause)
          const suspended = entry.older?.suspended
          if (suspended && expired) {
            if (cursorTargetsSession(address.taskId, beforeCursor, suspended.closed.thread))
              entry.beforeCursor = null
            return
          }
          if (expired) {
            entry.beforeCursor = null
            if (entry.edges) entry.edges.invalidCursor = beforeCursor
          }
          if (
            currentAddress.current &&
            runtimeTaskKey(currentAddress.current) === runtimeTaskKey(address)
          ) {
            const retryCursor = entry.beforeCursor
            const retry = async () => {
              if (!isCurrentPage()) return
              if (expired) await reloadTranscript(address, 'manual')
              else if (entry.beforeCursor === retryCursor) await readOlder(address)
            }
            entry.clearOlderFailure =
              onError(
                cause instanceof Error ? cause.message : String(cause),
                address,
                'older',
                retry
              ) || undefined
          }
        })
        .finally(() => {
          if (!isCurrentPage() || entry.older?.request !== request) return
          entry.older = undefined
          publish(address, entry)
        })
      entry.older = { request }
      publish(address, entry)
      return request
    },
    [currentAddress, failRead, entryFor, observeRead, onError, publish, reader, reloadTranscript]
  )

  const loadMoreMessagesBefore = useCallback(async () => {
    const address = currentAddress.current
    if (address) await loadOlder(address)
  }, [currentAddress, loadOlder])

  const forget = useCallback(
    (address: RuntimeTaskAddress) => {
      const key = runtimeTaskKey(address)
      const entry = entries.current.get(key)
      removeSnapshot(entries.current, key)
      void (entry?.store ?? cache?.preview(previewAddress(address)))?.write([])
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
      revokeDevices(removed, accountChanged ? 'account' : 'removed')
    },
    [revokeDevices]
  )

  return {
    messages,
    loading,
    historyLoaded,
    beforeCursor,
    historyPrunedThrough,
    loadingMoreMessagesBefore,
    activate,
    reset,
    discardDraft,
    stageUserMessage,
    fail,
    rename,
    dispatchMessages,
    dispatchToAddress,
    readEventScope,
    captureReceipt,
    readMessages,
    reloadTranscript,
    refreshingConversation,
    refreshConversation,
    loadMoreMessagesBefore,
    retainDevices,
    revokeDevices,
    forget,
  }
}
