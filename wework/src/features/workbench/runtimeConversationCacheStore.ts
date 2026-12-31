import type { RuntimeHandoffIndex } from './runtimeHandoffIndex'
import {
  mergeTranscriptRanges,
  type LoadedTranscriptRange,
} from '@wegent/chat-core/runtime-transcript-page'
import {
  migrateConversationViewport,
  clearConversationViewportCache,
  evictConversationViewport,
  getConversationViewportCacheStats,
} from '@wegent/collaboration/conversation/conversationViewportCache'
import { getDesktopE2ERuntimeConfig } from '@/e2e/runtime-config'
import { logSlowRuntimeSubscriber } from '@/lib/runtime-create-diagnostics'
import {
  getUnambiguousWorkbenchDeviceAliases,
  resolveWorkbenchDeviceAlias,
} from '@/lib/workbench-device'
import type {
  DeviceInfo,
  RuntimeGoal,
  RuntimePlanEventPayload,
  RuntimeTaskAddress,
} from '@/types/api'
import type {
  RuntimeConversationTurn,
  RuntimePaneQueuedMessage,
  RuntimePaneTranscript,
  RuntimeSubagentStatus,
  WorkbenchMessage,
} from '@/types/workbench'
import { runningAttachmentPreparation } from '@/lib/runtime-attachments'
import type { RuntimePaneMessageAction } from './runtimePaneMessages'
import {
  persistRuntimeConversationQueue,
  readPersistedRuntimeConversationQueues,
} from './runtimeConversationQueuePersistence'
import {
  excludeSupersededTurns,
  findClientUserTurn,
  findHistoryTurn,
  hasStartedTurnForMessage,
  hasUnsettledHistory,
  indexRuntimeHistorySnapshot,
  mergeRuntimeConversationTurns,
} from './runtimeConversationTurns'

const MAX_CONVERSATION_CACHE_ENTRIES = 50
export const MAX_RUNTIME_SUBAGENT_STATUSES = 256
const TERMINAL_CONVERSATION_IDLE_TTL_MS = 5 * 60 * 1000
type Listener = (action?: RuntimePaneMessageAction, coalesced?: boolean) => void
interface Subscription {
  key: string
  listener: Listener
  registration?: Error
}

export interface RuntimeConversationMetadata {
  goal: RuntimeGoal | null
  taskPlan: RuntimePlanEventPayload | null
  subagentStatuses: RuntimeSubagentStatus[]
  handoffSegments: RuntimeHandoffIndex
}

// Stream subscribers repeatedly read the same conversation. Keep the most
// recent entry in place instead of creating a Map tombstone on every access.
class ConversationCache<T> extends Map<string, T> {
  private newest?: string

  override set(key: string, value: T) {
    // Alias migration uses ordinary Map writes and preserves existing order.
    if (!this.has(key)) this.newest = key
    return super.set(key, value)
  }

  touch(key: string) {
    const value = this.get(key)
    if (value !== undefined && key !== this.newest) this.promote(key, value)
    return value
  }

  private promote(key: string, value: T) {
    if (key !== this.newest) {
      super.delete(key)
      this.newest = key
    }
    super.set(key, value)
  }

  put(key: string, value: T, onEvict?: (key: string) => void) {
    if (typeof value === 'object' && value !== null) revisionByValue.set(value, nextRevision++)
    this.promote(key, value)
    while (this.size > MAX_CONVERSATION_CACHE_ENTRIES) {
      const oldestKey = this.keys().next().value
      if (oldestKey === undefined) return
      onEvict?.(oldestKey)
      this.delete(oldestKey)
    }
  }
}

export const turnsByConversation = new ConversationCache<RuntimeConversationTurn[]>()
export const loadedTranscriptRangesByConversation = new Map<string, LoadedTranscriptRange[]>()
interface TranscriptAuthority {
  source: WeakRef<RuntimePaneTranscript>
  scope: string | undefined
  threadId: string | null
  turns: Map<string, string>
}
const transcriptAuthorityByConversation = new Map<string, TranscriptAuthority>()
const pendingTerminalTranscripts = new Map<string, { turnId: string; scope?: string }>()

export function pendingTerminalTranscriptTurn(
  address: RuntimeTaskAddress,
  scope?: string
): string | null {
  const pending = pendingTerminalTranscripts.get(runtimeConversationKey(address))
  return pending && pending.scope === scope ? pending.turnId : null
}

export function beginTerminalTranscriptRead(
  address: RuntimeTaskAddress,
  turnId: string,
  scope?: string
): () => void {
  const pending = { turnId, scope }
  const key = runtimeConversationKey(address)
  pendingTerminalTranscripts.set(key, pending)
  notifyRuntimeConversation(key)
  return () => {
    const currentKey = runtimeConversationKey(address)
    if (pendingTerminalTranscripts.get(currentKey) !== pending) return
    pendingTerminalTranscripts.delete(currentKey)
    scheduleTerminalConversationEviction(currentKey)
    notifyRuntimeConversation(currentKey)
  }
}

/** Record only an accepted native hydration, never a live stream projection. */
export function recordRuntimeTranscriptAuthority(
  address: RuntimeTaskAddress,
  transcript: RuntimePaneTranscript,
  scope: string | undefined,
  threadId: string | null
): void {
  const key = runtimeConversationKey(address)
  if (!turnsByConversation.has(key) || (threadIdsByConversation.get(key) ?? null) !== threadId)
    return
  const currentTurns = turnsByConversation.get(key) ?? []
  transcriptAuthorityByConversation.set(key, {
    source: new WeakRef(transcript),
    scope,
    threadId,
    turns: new Map(
      transcript.turns.flatMap(turn => {
        const current = turn.id ? currentTurns[findHistoryTurn(currentTurns, turn.id)] : undefined
        return turn.id && !turn.contentTruncated && current?.status === turn.status
          ? [[turn.id, turn.status]]
          : []
      })
    ),
  })
}

// The weak reference doubles as a receipt that expires on replacement or eviction.
export function committedRuntimeTranscriptSource(address: RuntimeTaskAddress) {
  const key = runtimeConversationKey(address)
  const receipt = transcriptAuthorityByConversation.get(key)
  return receipt && receipt.threadId === threadIdsByConversation.get(key)
    ? receipt.source
    : undefined
}

export function hasRuntimeTranscriptAuthority(
  address: RuntimeTaskAddress,
  turnId: string | null | undefined,
  outcome: 'succeeded' | 'failed' | 'cancelled' | undefined,
  scope?: string
): boolean {
  if (!turnId || !outcome) return false
  const key = runtimeConversationKey(address)
  const receipt = transcriptAuthorityByConversation.get(key)
  const threadId = threadIdsByConversation.get(key) ?? null
  if (
    !receipt ||
    receipt.scope !== scope ||
    receipt.threadId !== threadId ||
    (address.threadId && address.threadId !== threadId)
  )
    return false
  const status = receipt.turns.get(turnId)
  return outcome === 'succeeded' ? status === 'done' || status === 'completed' : status === outcome
}

export const threadIdsByConversation = new Map<string, string>()
export const supersededTurnIdsByConversation = new Map<string, Set<string>>()
export const projectedMessagesByConversation = new ConversationCache<{
  turns: RuntimeConversationTurn[]
  messages: WorkbenchMessage[]
}>()
export const metadataByConversation = new ConversationCache<RuntimeConversationMetadata>()
export const messageStructureRevisionByConversation = new Map<string, number>()
const listenersByConversation = new Map<string, Set<Subscription>>()
const metadataListenersByConversation = new Map<
  string,
  Set<{ key: string; listener: () => void }>
>()
const retainingListenersByConversation = new Map<string, Set<Subscription>>()
const archivedConversationKeys = new Set<string>()
export const hydrationByConversation = new Map<
  string,
  { token: symbol; bufferedActions: RuntimePaneMessageAction[] }
>()
export const queuedMessagesByConversation = new ConversationCache<RuntimePaneQueuedMessage[]>()
export const queuesWithSequenceFollowers = new WeakSet<RuntimePaneQueuedMessage[]>()

export const queuedMessagesPausedByConversation = new ConversationCache<boolean>()

// A message id identifies a delivery within its own queue, including across reloads.
const pendingReceipts = new WeakMap<
  RuntimePaneQueuedMessage[],
  { restored: Set<string>; sending: string[] }
>()

function indexQueue(
  messages: RuntimePaneQueuedMessage[],
  restoredIds?: ReadonlySet<string> | 'all'
) {
  const restored = new Set<string>()
  const sending: string[] = []
  for (const message of messages) {
    if (
      message.sequenceFollower &&
      !message.runtimeQueued &&
      (message.status === 'queued' || message.status === 'sending')
    ) {
      queuesWithSequenceFollowers.add(messages)
    }
    // Once this window sends a restored message, its own request decides the outcome.
    if (message.status === 'sending') {
      if (message.deliveryMode === 'message') sending.push(message.id)
    } else if (restoredIds === 'all' || restoredIds?.has(message.id)) {
      restored.add(message.id)
    }
  }
  if (restored.size || sending.length) pendingReceipts.set(messages, { restored, sending })
  return messages
}

/** Bring back follow-ups that a reload or quit left unsent. The user resumes them explicitly. */
export function restoreRuntimeConversationQueues(): void {
  for (const [key, messages] of readPersistedRuntimeConversationQueues()) {
    if (queuedMessagesByConversation.has(key)) continue
    queuedMessagesByConversation.put(key, indexQueue(messages, 'all'))
    if (messages.some(message => message.status === 'queued')) {
      queuedMessagesPausedByConversation.put(key, true)
    }
    notifyRuntimeConversation(key)
  }
}

function persistQueue(key: string): void {
  persistRuntimeConversationQueue(key, queuedMessagesByConversation.get(key) ?? [])
}

const uploadOwners = new WeakMap<object, Set<string>>()

/** An upload finishes without a queue update, so save its result as soon as it is known. */
function persistFinishedUploads(key: string, messages: RuntimePaneQueuedMessage[]): void {
  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      if (attachment.status === 'ready') continue
      const watching = uploadOwners.get(attachment)
      if (watching) {
        watching.add(key)
        continue
      }
      const preparation = runningAttachmentPreparation(attachment)
      if (!preparation) continue
      const owners = new Set([key])
      uploadOwners.set(attachment, owners)
      void preparation.then(prepared => {
        uploadOwners.delete(attachment)
        if (!prepared) return
        // The queue may hold a copy that the preparation itself does not update.
        if (prepared !== attachment) Object.assign(attachment, prepared)
        for (const owner of owners) {
          const queue = queuedMessagesByConversation.get(owner)
          if (queue?.some(item => item.attachments?.includes(attachment))) persistQueue(owner)
        }
      })
    }
  }
}
export const interruptedGuidanceIdsByConversation = new Map<string, Set<string>>()
const pendingStreamingNotifications = new Map<string, ReturnType<typeof globalThis.setTimeout>>()
const terminalConversationEvictionTimers = new Map<
  string,
  ReturnType<typeof globalThis.setTimeout>
>()
export const goalSnapshotVersionsByConversation = new Map<string, number>()
const canonicalDeviceIdByAlias = new Map<string, string>()
let revisionByValue = new WeakMap<object, number>()
let nextRevision = 1

// Metadata, presentation and transcript reads often address the same task in
// succession. Keep only the last key, without retaining an address or its handles.
let lastDeviceId: string | undefined
let lastTaskId: string | undefined
let lastConversationKey: string | undefined

function clearLastConversationKey() {
  lastDeviceId = lastTaskId = lastConversationKey = undefined
}

export function runtimeConversationKey({ deviceId, taskId }: RuntimeTaskAddress): string {
  if (lastConversationKey !== undefined && deviceId === lastDeviceId && taskId === lastTaskId) {
    return lastConversationKey
  }
  const canonical = resolveWorkbenchDeviceAlias(canonicalDeviceIdByAlias, deviceId.trim())
  lastDeviceId = deviceId
  lastTaskId = taskId
  lastConversationKey = `${canonical}:${taskId}`
  return lastConversationKey
}

export function syncRuntimeConversationDeviceAliases(devices: DeviceInfo[]): void {
  let changed = false
  for (const [alias, canonical] of getUnambiguousWorkbenchDeviceAliases(devices)) {
    if (canonicalDeviceIdByAlias.get(alias) === canonical) continue
    canonicalDeviceIdByAlias.set(alias, canonical)
    changed = true
  }
  if (!changed) return
  clearLastConversationKey()

  const aliases = [...canonicalDeviceIdByAlias.keys()].sort((a, b) => b.length - a.length)
  const keys = new Set(conversationMaps().flatMap(entries => [...entries.keys()]))
  const migratedKeys = new Set<string>()
  for (const key of keys) {
    const alias = aliases.find(candidate => key.startsWith(`${candidate}:`))
    if (!alias) continue
    const nextKey = runtimeConversationKey({ deviceId: alias, taskId: key.slice(alias.length + 1) })
    if (nextKey === key) continue
    migrateRuntimeConversation(key, nextKey)
    migratedKeys.add(nextKey)
  }
  for (const key of migratedKeys) {
    scheduleTerminalConversationEviction(key)
    notifyRuntimeConversation(key)
    notifyRuntimeConversationMetadata(key)
  }
}

function conversationMaps(): Map<string, unknown>[] {
  return [
    turnsByConversation,
    loadedTranscriptRangesByConversation,
    transcriptAuthorityByConversation,
    pendingTerminalTranscripts,
    threadIdsByConversation,
    supersededTurnIdsByConversation,
    projectedMessagesByConversation,
    metadataByConversation,
    messageStructureRevisionByConversation,
    listenersByConversation,
    metadataListenersByConversation,
    retainingListenersByConversation,
    hydrationByConversation,
    queuedMessagesByConversation,
    queuedMessagesPausedByConversation,
    interruptedGuidanceIdsByConversation,
    pendingStreamingNotifications,
    terminalConversationEvictionTimers,
    goalSnapshotVersionsByConversation,
  ]
}

function migrateRuntimeConversation(previousKey: string, nextKey: string): void {
  cancelPendingStreamingNotification(previousKey)
  cancelTerminalConversationEviction(previousKey)
  cancelTerminalConversationEviction(nextKey)
  const previousThread = threadIdsByConversation.get(previousKey)
  const currentThread = threadIdsByConversation.get(nextKey)
  const replacedThread = Boolean(
    previousThread && currentThread && previousThread !== currentThread
  )
  if (replacedThread) {
    turnsByConversation.delete(previousKey)
    loadedTranscriptRangesByConversation.delete(previousKey)
    transcriptAuthorityByConversation.delete(previousKey)
    pendingTerminalTranscripts.delete(previousKey)
    hydrationByConversation.delete(previousKey)
    supersededTurnIdsByConversation.delete(previousKey)
    evictConversationViewport(previousKey)
  }
  moveEntry(loadedTranscriptRangesByConversation, previousKey, nextKey, mergeTranscriptRanges)
  moveEntry(threadIdsByConversation, previousKey, nextKey, (_, current) => current)
  moveEntry(pendingTerminalTranscripts, previousKey, nextKey, (_, current) => current)
  moveEntry(transcriptAuthorityByConversation, previousKey, nextKey, (previous, current) => ({
    ...current,
    turns:
      previous.scope === current.scope
        ? new Map([...previous.turns, ...current.turns])
        : current.turns,
  }))
  // Resolve retry attempts across both aliases before matching their user messages.
  const retired = new Set<string>()
  moveEntry(metadataByConversation, previousKey, nextKey, (previous, current) =>
    mergeMetadata(
      previous,
      current,
      (goalSnapshotVersionsByConversation.get(previousKey) ?? 0) >
        (goalSnapshotVersionsByConversation.get(nextKey) ?? 0),
      retired
    )
  )
  const handoffs = metadataByConversation.get(nextKey)?.handoffSegments
  handoffs?.collectRetiredNativeTurns(turnsByConversation.get(previousKey), retired)
  handoffs?.collectRetiredNativeTurns(turnsByConversation.get(nextKey), retired)
  moveEntry(supersededTurnIdsByConversation, previousKey, nextKey, mergeSets)
  const existing = supersededTurnIdsByConversation.get(nextKey)
  const superseded = existing && retired.size ? mergeSets(existing, retired) : (existing ?? retired)
  if (retired.size) supersededTurnIdsByConversation.set(nextKey, superseded)
  if (superseded.size) {
    removeSupersededAliasTurns(previousKey, superseded)
    removeSupersededAliasTurns(nextKey, superseded)
  }
  moveEntry(turnsByConversation, previousKey, nextKey, (previous, current) =>
    isMoreRecent(previous, current)
      ? mergeRuntimeConversationTurns(current, previous)
      : mergeRuntimeConversationTurns(previous, current)
  )
  projectedMessagesByConversation.delete(previousKey)
  projectedMessagesByConversation.delete(nextKey)
  messageStructureRevisionByConversation.delete(previousKey)
  messageStructureRevisionByConversation.set(
    nextKey,
    (messageStructureRevisionByConversation.get(nextKey) ?? 0) + 1
  )
  for (const subscription of listenersByConversation.get(previousKey) ?? []) {
    subscription.key = nextKey
  }
  for (const subscription of metadataListenersByConversation.get(previousKey) ?? []) {
    subscription.key = nextKey
  }
  moveEntry(listenersByConversation, previousKey, nextKey, mergeSets)
  moveEntry(metadataListenersByConversation, previousKey, nextKey, mergeSets)
  moveEntry(retainingListenersByConversation, previousKey, nextKey, mergeSets)
  moveEntry(hydrationByConversation, previousKey, nextKey, (previous, current) => ({
    token: current.token,
    bufferedActions: [...previous.bufferedActions, ...current.bufferedActions],
  }))
  const movesQueue = queuedMessagesByConversation.has(previousKey)
  moveEntry(queuedMessagesByConversation, previousKey, nextKey, (previous, current) => {
    const messages = isMoreRecent(previous, current)
      ? [...current, ...previous]
      : [...previous, ...current]
    return indexQueue(
      [...new Map(messages.map(message => [message.id, message])).values()].sort((left, right) =>
        left.createdAt.localeCompare(right.createdAt)
      ),
      new Set([
        ...(pendingReceipts.get(previous)?.restored ?? []),
        ...(pendingReceipts.get(current)?.restored ?? []),
      ])
    )
  })
  if (movesQueue) {
    persistFinishedUploads(nextKey, queuedMessagesByConversation.get(nextKey) ?? [])
    persistQueue(previousKey)
    persistQueue(nextKey)
  }
  moveEntry(queuedMessagesPausedByConversation, previousKey, nextKey, (_, current) => current)
  moveEntry(interruptedGuidanceIdsByConversation, previousKey, nextKey, mergeSets)
  moveEntry(goalSnapshotVersionsByConversation, previousKey, nextKey, Math.max)
  const turns = turnsByConversation.get(nextKey) ?? []
  indexRuntimeHistorySnapshot(turns)
  reconcileAcceptedQueuedMessages(nextKey, turns)
  migrateConversationViewport(previousKey, nextKey)
}

function removeSupersededAliasTurns(key: string, superseded: ReadonlySet<string>): void {
  const turns = turnsByConversation.get(key)
  if (!turns) return
  const visible = excludeSupersededTurns(turns, superseded)
  if (visible.length === turns.length) return
  revisionByValue.set(visible, valueRevision(turns))
  turnsByConversation.set(key, visible)
}

function moveEntry<T>(
  entries: Map<string, T>,
  previousKey: string,
  nextKey: string,
  merge: (previous: T, current: T) => T
): void {
  const previous = entries.get(previousKey)
  if (previous === undefined) return
  const current = entries.get(nextKey)
  const next = current === undefined ? previous : merge(previous, current)
  if (typeof next === 'object' && next !== null) {
    revisionByValue.set(next, Math.max(valueRevision(previous), valueRevision(current)))
  }
  entries.set(nextKey, next)
  entries.delete(previousKey)
}

function valueRevision(value: unknown): number {
  return typeof value === 'object' && value !== null ? (revisionByValue.get(value) ?? 0) : 0
}

function isMoreRecent(previous: unknown, current: unknown): boolean {
  return valueRevision(previous) > valueRevision(current)
}

function mergeSets<T>(previous: Set<T>, current: Set<T>): Set<T> {
  return new Set([...previous, ...current])
}

function mergeMetadata(
  previous: RuntimeConversationMetadata,
  current: RuntimeConversationMetadata,
  previousGoalIsNewer: boolean,
  retired: Set<string>
): RuntimeConversationMetadata {
  const statuses = new Map(current.subagentStatuses.map(status => [status.id, status]))
  for (const status of previous.subagentStatuses) {
    const existing = statuses.get(status.id)
    if (!existing || (status.updatedAtMs ?? 0) > (existing.updatedAtMs ?? 0)) {
      statuses.set(status.id, status)
    }
  }
  return {
    goal:
      previous.goal && current.goal
        ? previous.goal.updatedAt > current.goal.updatedAt
          ? previous.goal
          : current.goal
        : previousGoalIsNewer
          ? previous.goal
          : current.goal,
    taskPlan: current.taskPlan ?? previous.taskPlan,
    subagentStatuses: [...statuses.values()]
      .sort((left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0))
      .slice(0, MAX_RUNTIME_SUBAGENT_STATUSES),
    handoffSegments:
      current.handoffSegments.length >= previous.handoffSegments.length
        ? current.handoffSegments.mergeAlias(previous.handoffSegments, retired)
        : previous.handoffSegments.mergeAlias(current.handoffSegments, retired),
  }
}

export function subscribeRuntimeConversation(
  address: RuntimeTaskAddress,
  listener: Listener,
  options?: { retainWhileSubscribed?: boolean }
): () => void {
  const key = runtimeConversationKey(address)
  const subscription: Subscription = { key, listener }
  if (import.meta.env.VITE_WEWORK_E2E === 'true') subscription.registration = new Error()
  const listeners = listenersByConversation.get(key) ?? new Set()
  listeners.add(subscription)
  listenersByConversation.set(key, listeners)
  if (options?.retainWhileSubscribed !== false) {
    cancelTerminalConversationEviction(key)
    const retainingListeners = retainingListenersByConversation.get(key) ?? new Set()
    retainingListeners.add(subscription)
    retainingListenersByConversation.set(key, retainingListeners)
  }
  return () => {
    const currentKey = subscription.key
    const currentListeners = listenersByConversation.get(currentKey)
    currentListeners?.delete(subscription)
    if (currentListeners?.size === 0) listenersByConversation.delete(currentKey)
    const retainingListeners = retainingListenersByConversation.get(currentKey)
    retainingListeners?.delete(subscription)
    if (retainingListeners?.size === 0) retainingListenersByConversation.delete(currentKey)
    // Scrolling a summary out of view must not extend an existing idle deadline.
    if (
      options?.retainWhileSubscribed !== false ||
      !terminalConversationEvictionTimers.has(currentKey)
    ) {
      scheduleTerminalConversationEviction(currentKey)
    }
  }
}

export function scheduleStreamingConversationNotification(key: string): void {
  if (!listenersByConversation.has(key) || pendingStreamingNotifications.has(key)) return

  const flush = () => {
    pendingStreamingNotifications.delete(key)
    notifyRuntimeConversation(key, undefined, true)
  }
  // Leave time for queued native events before another expensive transcript layout.
  // Completion and interactive actions cancel this timer and publish immediately.
  pendingStreamingNotifications.set(key, globalThis.setTimeout(flush, 100))
}

export function subscribeRuntimeConversationMetadata(
  address: RuntimeTaskAddress,
  listener: () => void
): () => void {
  const key = runtimeConversationKey(address)
  const subscription = { key, listener }
  const listeners = metadataListenersByConversation.get(key) ?? new Set()
  listeners.add(subscription)
  metadataListenersByConversation.set(key, listeners)
  return () => {
    const currentKey = subscription.key
    const currentListeners = metadataListenersByConversation.get(currentKey)
    currentListeners?.delete(subscription)
    if (currentListeners?.size === 0) metadataListenersByConversation.delete(currentKey)
  }
}

export function notifyRuntimeConversationMetadata(key: string): void {
  metadataListenersByConversation.get(key)?.forEach(subscription => {
    subscription.listener()
  })
}

export function notifyRuntimeConversation(
  key: string,
  action?: RuntimePaneMessageAction,
  coalesced = false
): void {
  listenersByConversation.get(key)?.forEach(subscription => {
    const registration =
      action?.type === 'assistant_started' ? subscription.registration : undefined
    const startedAt = registration ? performance.now() : 0
    if (coalesced) subscription.listener(action, true)
    else subscription.listener(action)
    if (registration) {
      logSlowRuntimeSubscriber(
        'slow-conversation-start-subscriber',
        registration,
        startedAt,
        performance.now() - startedAt
      )
    }
  })
}

const terminalTranscriptStatuses = new Set(['done', 'completed', 'failed', 'cancelled'])

export function getRuntimeConversationMessageStructureRevision(
  address: RuntimeTaskAddress | null | undefined
): number {
  if (!address) return 0
  return messageStructureRevisionByConversation.get(runtimeConversationKey(address)) ?? 0
}

export function cacheRuntimeConversationTurns(
  key: string,
  turns: RuntimeConversationTurn[],
  changedTurns: RuntimeConversationTurn[] | string = turns,
  structuralChange = true
): void {
  if (archivedConversationKeys.has(key)) return
  if (structuralChange) {
    messageStructureRevisionByConversation.set(
      key,
      (messageStructureRevisionByConversation.get(key) ?? 0) + 1
    )
  }
  if (turns.length === 0) transcriptAuthorityByConversation.delete(key)
  const authority = transcriptAuthorityByConversation.get(key)
  if (authority?.turns.size) {
    if (typeof changedTurns === 'string') {
      // A stream action only changes the addressed turn, including when its
      // opening message arrives after a transcript refresh.
      if (authority.turns.has(changedTurns)) {
        const turn = turns[findHistoryTurn(turns, changedTurns)]
        if (turn && !terminalTranscriptStatuses.has(turn.status))
          authority.turns.delete(changedTurns)
      }
    } else {
      // A history prepend only changes the incoming page and its split boundary.
      for (const { id, status } of changedTurns) {
        if (id && !terminalTranscriptStatuses.has(status)) authority.turns.delete(id)
      }
    }
  }
  if (turnsByConversation.get(key) !== turns) projectedMessagesByConversation.delete(key)
  turnsByConversation.put(key, turns, evictedKey => {
    projectedMessagesByConversation.delete(evictedKey)
    messageStructureRevisionByConversation.delete(evictedKey)
    loadedTranscriptRangesByConversation.delete(evictedKey)
    transcriptAuthorityByConversation.delete(evictedKey)
    cancelPendingStreamingNotification(evictedKey)
    cancelTerminalConversationEviction(evictedKey)
  })
  reconcileAcceptedQueuedMessages(key, turns, structuralChange)
  scheduleTerminalConversationEviction(key)
}

export function cacheRuntimeConversationQueuedMessagesByKey(
  key: string,
  messages: RuntimePaneQueuedMessage[]
): void {
  if (archivedConversationKeys.has(key)) return
  if (messages.length === 0) {
    queuedMessagesByConversation.delete(key)
    scheduleTerminalConversationEviction(key)
  } else {
    cancelTerminalConversationEviction(key)
    const previous = queuedMessagesByConversation.get(key)
    queuedMessagesByConversation.put(
      key,
      indexQueue(messages, previous && pendingReceipts.get(previous)?.restored),
      evicted => persistRuntimeConversationQueue(evicted, [])
    )
    persistFinishedUploads(key, messages)
  }
  persistQueue(key)
  notifyRuntimeConversation(key)
}

function reconcileAcceptedQueuedMessages(
  key: string,
  turns: RuntimeConversationTurn[],
  structuralChange = true
): void {
  const queued = queuedMessagesByConversation.get(key)
  if (!queued) return
  const receipts = pendingReceipts.get(queued)
  if (!receipts) return
  let accepted: Set<string> | undefined
  // Content deltas can start a reply, but cannot add a client user identity.
  for (const id of receipts.sending) {
    if (!hasStartedTurnForMessage(turns, id)) continue
    accepted ??= new Set()
    accepted.add(id)
  }
  let droppedRestored = false
  if (structuralChange) {
    for (const id of receipts.restored) {
      if (findClientUserTurn(turns, id) < 0) continue
      accepted ??= new Set()
      accepted.add(id)
      droppedRestored = true
    }
  }
  if (!accepted) return
  const remaining = queued.filter(message => !accepted.has(message.id))
  if (droppedRestored && remaining.length === 0) queuedMessagesPausedByConversation.delete(key)
  cacheRuntimeConversationQueuedMessagesByKey(key, remaining)
}

export function turnContainsClientUserMessage(
  turn: RuntimeConversationTurn,
  clientUserMessageId: string | undefined
): boolean {
  if (!clientUserMessageId) return false
  return (
    turn.clientUserMessageId === clientUserMessageId ||
    turn.items.some(item => item.type === 'user_message' && item.id === clientUserMessageId)
  )
}

export function evictRuntimeConversationKey(
  key: string,
  reason: 'idle' | 'explicit' = 'explicit'
): void {
  cancelPendingStreamingNotification(key)
  cancelTerminalConversationEviction(key)
  turnsByConversation.delete(key)
  loadedTranscriptRangesByConversation.delete(key)
  transcriptAuthorityByConversation.delete(key)
  pendingTerminalTranscripts.delete(key)
  projectedMessagesByConversation.delete(key)
  metadataByConversation.delete(key)
  messageStructureRevisionByConversation.delete(key)
  goalSnapshotVersionsByConversation.delete(key)
  hydrationByConversation.delete(key)
  if (queuedMessagesByConversation.delete(key)) persistQueue(key)
  // A paused queue can outlive its idle transcript, even before the next message arrives.
  if (reason !== 'idle') queuedMessagesPausedByConversation.delete(key)
  interruptedGuidanceIdsByConversation.delete(key)
  evictConversationViewport(key)
}

export function markRuntimeConversationArchived(key: string): void {
  archivedConversationKeys.add(key)
}

export function isRuntimeConversationArchived(address: RuntimeTaskAddress): boolean {
  return (
    archivedConversationKeys.size > 0 &&
    archivedConversationKeys.has(runtimeConversationKey(address))
  )
}

export function unmarkRuntimeConversationArchived(key: string): void {
  archivedConversationKeys.delete(key)
}

function terminalConversationIdleTtlMs(): number {
  const config = getDesktopE2ERuntimeConfig()
  const configured = config.conversationCacheIdleTtlMs
  return config.controlUrl &&
    !config.disabled &&
    typeof configured === 'number' &&
    Number.isInteger(configured) &&
    configured > 0
    ? configured
    : TERMINAL_CONVERSATION_IDLE_TTL_MS
}

export function getRuntimeConversationCacheStats() {
  return {
    messageEntries: turnsByConversation.size,
    idleTtlMs: terminalConversationIdleTtlMs(),
    ...getConversationViewportCacheStats(),
  }
}

export function clearRuntimeConversationCacheStore(): void {
  pendingStreamingNotifications.forEach(timer => globalThis.clearTimeout(timer))
  terminalConversationEvictionTimers.forEach(timer => globalThis.clearTimeout(timer))
  for (const entries of conversationMaps()) {
    entries.clear()
  }
  canonicalDeviceIdByAlias.clear()
  clearLastConversationKey()
  archivedConversationKeys.clear()
  revisionByValue = new WeakMap()
  nextRevision = 1
  clearConversationViewportCache()
}

export function cancelPendingStreamingNotification(key: string): void {
  const timer = pendingStreamingNotifications.get(key)
  if (timer === undefined) return
  pendingStreamingNotifications.delete(key)
  globalThis.clearTimeout(timer)
}

export function scheduleTerminalConversationEviction(key: string): void {
  cancelTerminalConversationEviction(key)
  if (!canEvictTerminalConversation(key)) return
  const timer = globalThis.setTimeout(() => {
    terminalConversationEvictionTimers.delete(key)
    if (!canEvictTerminalConversation(key)) return
    evictRuntimeConversationKey(key, 'idle')
    notifyRuntimeConversation(key)
  }, terminalConversationIdleTtlMs())
  terminalConversationEvictionTimers.set(key, timer)
}

function canEvictTerminalConversation(key: string): boolean {
  const turns = turnsByConversation.get(key)
  return Boolean(
    turns &&
    !retainingListenersByConversation.has(key) &&
    !hydrationByConversation.has(key) &&
    !pendingTerminalTranscripts.has(key) &&
    (queuedMessagesByConversation.get(key)?.length ?? 0) === 0 &&
    !hasUnsettledHistory(turns)
  )
}

export function cancelTerminalConversationEviction(key: string): void {
  const timer = terminalConversationEvictionTimers.get(key)
  if (timer === undefined) return
  globalThis.clearTimeout(timer)
  terminalConversationEvictionTimers.delete(key)
}
