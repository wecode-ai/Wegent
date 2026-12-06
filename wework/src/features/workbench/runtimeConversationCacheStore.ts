import {
  migrateConversationViewport,
  clearConversationViewportCache,
  evictConversationViewport,
  getConversationViewportCacheStats,
} from '@wegent/collaboration/conversation/conversationViewportCache'
import { getDesktopE2ERuntimeConfig } from '@/e2e/runtime-config'
import {
  logRuntimeTaskCreateStage,
  runtimeSubscriberSources,
} from '@/lib/runtime-create-diagnostics'
import { getUnambiguousWorkbenchDeviceAliases } from '@/lib/workbench-device'
import type {
  DeviceInfo,
  RuntimeGoal,
  RuntimePlanEventPayload,
  RuntimeTaskAddress,
} from '@/types/api'
import type {
  RuntimeConversationTurn,
  RuntimePaneQueuedMessage,
  RuntimeSubagentStatus,
  WorkbenchMessage,
} from '@/types/workbench'
import type { RuntimePaneMessageAction } from './runtimePaneMessages'
import { mergeRuntimeConversationTurns } from './runtimeConversationTurns'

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
}

export const turnsByConversation = new Map<string, RuntimeConversationTurn[]>()
interface TranscriptAuthority {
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
  turns: RuntimeConversationTurn[],
  scope: string | undefined,
  threadId: string | null
): void {
  const key = runtimeConversationKey(address)
  if (!turnsByConversation.has(key) || (threadIdsByConversation.get(key) ?? null) !== threadId)
    return
  const currentTurns = turnsByConversation.get(key) ?? []
  transcriptAuthorityByConversation.set(key, {
    scope,
    threadId,
    turns: new Map(
      turns.flatMap(turn => {
        const current = currentTurns.find(candidate => candidate.id === turn.id)
        return turn.id && !turn.contentTruncated && current?.status === turn.status
          ? [[turn.id, turn.status]]
          : []
      })
    ),
  })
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
export const projectedMessagesByConversation = new Map<
  string,
  { turns: RuntimeConversationTurn[]; messages: WorkbenchMessage[] }
>()
export const metadataByConversation = new Map<string, RuntimeConversationMetadata>()
const listenersByConversation = new Map<string, Set<Subscription>>()
const retainingListenersByConversation = new Map<string, Set<Subscription>>()
const archivedConversationKeys = new Set<string>()
export const hydrationByConversation = new Map<
  string,
  { token: symbol; bufferedActions: RuntimePaneMessageAction[] }
>()
export const queuedMessagesByConversation = new Map<string, RuntimePaneQueuedMessage[]>()
export const queuesWithSequenceFollowers = new WeakSet<RuntimePaneQueuedMessage[]>()

function recordSequenceFollowers(messages: RuntimePaneQueuedMessage[]) {
  if (
    messages.some(
      message =>
        message.sequenceFollower &&
        !message.runtimeQueued &&
        (message.status === 'queued' || message.status === 'sending')
    )
  ) {
    queuesWithSequenceFollowers.add(messages)
  }
  return messages
}
export const queuedMessagesPausedByConversation = new Map<string, boolean>()
export const interruptedGuidanceIdsByConversation = new Map<string, Set<string>>()
const pendingStreamingNotifications = new Map<string, () => void>()
const terminalConversationEvictionTimers = new Map<
  string,
  ReturnType<typeof globalThis.setTimeout>
>()
export const goalSnapshotVersionsByConversation = new Map<string, number>()
const canonicalDeviceIdByAlias = new Map<string, string>()
let revisionByValue = new WeakMap<object, number>()
let nextRevision = 1

export function runtimeConversationKey(address: RuntimeTaskAddress): string {
  return `${canonicalRuntimeConversationDeviceId(address.deviceId)}:${address.taskId}`
}

export function syncRuntimeConversationDeviceAliases(devices: DeviceInfo[]): void {
  let changed = false
  for (const [alias, canonical] of getUnambiguousWorkbenchDeviceAliases(devices)) {
    if (canonicalDeviceIdByAlias.get(alias) === canonical) continue
    canonicalDeviceIdByAlias.set(alias, canonical)
    changed = true
  }
  if (!changed) return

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
  }
}

function canonicalRuntimeConversationDeviceId(deviceId: string): string {
  let current = deviceId.trim()
  const visited = new Set<string>()
  while (!visited.has(current)) {
    visited.add(current)
    const canonical = canonicalDeviceIdByAlias.get(current)
    if (!canonical || canonical === current) break
    current = canonical
  }
  return current
}

function conversationMaps(): Map<string, unknown>[] {
  return [
    turnsByConversation,
    transcriptAuthorityByConversation,
    pendingTerminalTranscripts,
    threadIdsByConversation,
    supersededTurnIdsByConversation,
    projectedMessagesByConversation,
    metadataByConversation,
    listenersByConversation,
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
    transcriptAuthorityByConversation.delete(previousKey)
    pendingTerminalTranscripts.delete(previousKey)
    hydrationByConversation.delete(previousKey)
    supersededTurnIdsByConversation.delete(previousKey)
    evictConversationViewport(previousKey)
  }
  moveEntry(threadIdsByConversation, previousKey, nextKey, (_, current) => current)
  moveEntry(pendingTerminalTranscripts, previousKey, nextKey, (_, current) => current)
  moveEntry(transcriptAuthorityByConversation, previousKey, nextKey, (previous, current) => ({
    ...current,
    turns:
      previous.scope === current.scope
        ? new Map([...previous.turns, ...current.turns])
        : current.turns,
  }))
  moveEntry(
    supersededTurnIdsByConversation,
    previousKey,
    nextKey,
    (previous, current) => new Set([...previous, ...current])
  )
  moveEntry(turnsByConversation, previousKey, nextKey, (previous, current) =>
    isMoreRecent(previous, current)
      ? mergeRuntimeConversationTurns(current, previous)
      : mergeRuntimeConversationTurns(previous, current)
  )
  projectedMessagesByConversation.delete(previousKey)
  projectedMessagesByConversation.delete(nextKey)
  moveEntry(metadataByConversation, previousKey, nextKey, (previous, current) =>
    mergeMetadata(
      previous,
      current,
      (goalSnapshotVersionsByConversation.get(previousKey) ?? 0) >
        (goalSnapshotVersionsByConversation.get(nextKey) ?? 0)
    )
  )
  for (const subscription of listenersByConversation.get(previousKey) ?? []) {
    subscription.key = nextKey
  }
  moveEntry(listenersByConversation, previousKey, nextKey, mergeSets)
  moveEntry(retainingListenersByConversation, previousKey, nextKey, mergeSets)
  moveEntry(hydrationByConversation, previousKey, nextKey, (previous, current) => ({
    token: current.token,
    bufferedActions: [...previous.bufferedActions, ...current.bufferedActions],
  }))
  moveEntry(queuedMessagesByConversation, previousKey, nextKey, (previous, current) => {
    const messages = isMoreRecent(previous, current)
      ? [...current, ...previous]
      : [...previous, ...current]
    return recordSequenceFollowers(
      [...new Map(messages.map(message => [message.id, message])).values()].sort((left, right) =>
        left.createdAt.localeCompare(right.createdAt)
      )
    )
  })
  moveEntry(queuedMessagesPausedByConversation, previousKey, nextKey, (_, current) => current)
  moveEntry(interruptedGuidanceIdsByConversation, previousKey, nextKey, mergeSets)
  moveEntry(goalSnapshotVersionsByConversation, previousKey, nextKey, Math.max)
  reconcileAcceptedQueuedMessages(nextKey, turnsByConversation.get(nextKey) ?? [])
  migrateConversationViewport(previousKey, nextKey)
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
  previousGoalIsNewer: boolean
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
    scheduleTerminalConversationEviction(currentKey)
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
  const timer = globalThis.setTimeout(flush, 100)
  pendingStreamingNotifications.set(key, () => globalThis.clearTimeout(timer))
}

type RuntimeBlockAction = Extract<
  RuntimePaneMessageAction,
  { type: 'block_created' | 'block_updated' }
>
let blockNotifications: { blockId: string; pending: Map<string, RuntimeBlockAction> } | undefined

/** A native completion can merge its block and apply its patch synchronously. */
export function batchRuntimeConversationBlockNotifications(
  blockId: string,
  handle: () => void
): void {
  const previous = blockNotifications
  const pending = new Map<string, RuntimeBlockAction>()
  blockNotifications = { blockId, pending }
  try {
    handle()
  } finally {
    blockNotifications = previous
    for (const [key, action] of pending) deliverRuntimeConversationNotification(key, action)
  }
}

export function notifyRuntimeConversation(
  key: string,
  action?: RuntimePaneMessageAction,
  coalesced = false
): void {
  const batch = blockNotifications
  if (
    batch &&
    ((action?.type === 'block_created' && action.block.id === batch.blockId) ||
      (action?.type === 'block_updated' && action.blockId === batch.blockId))
  ) {
    batch.pending.set(key, action)
    return
  }
  deliverRuntimeConversationNotification(key, action, coalesced)
}

function deliverRuntimeConversationNotification(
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
      const durationMs = performance.now() - startedAt
      if (durationMs >= 16) {
        logRuntimeTaskCreateStage('slow-conversation-start-subscriber', {
          startedAt,
          durationMs,
          sources: runtimeSubscriberSources(registration),
        })
      }
    }
  })
}

const terminalTranscriptStatuses = new Set(['done', 'completed', 'failed', 'cancelled'])

export function cacheRuntimeConversationTurns(key: string, turns: RuntimeConversationTurn[]): void {
  if (archivedConversationKeys.has(key)) return
  if (turns.length === 0) transcriptAuthorityByConversation.delete(key)
  const authority = transcriptAuthorityByConversation.get(key)
  if (authority?.turns.size) {
    for (const { id, status } of turns) {
      if (id && !terminalTranscriptStatuses.has(status)) authority.turns.delete(id)
    }
  }
  if (turnsByConversation.get(key) !== turns) projectedMessagesByConversation.delete(key)
  cacheBoundedEntry(turnsByConversation, key, turns, evictedKey => {
    projectedMessagesByConversation.delete(evictedKey)
    transcriptAuthorityByConversation.delete(evictedKey)
    cancelPendingStreamingNotification(evictedKey)
    cancelTerminalConversationEviction(evictedKey)
  })
  reconcileAcceptedQueuedMessages(key, turns)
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
    cacheBoundedEntry(queuedMessagesByConversation, key, recordSequenceFollowers(messages))
  }
  notifyRuntimeConversation(key)
}

function reconcileAcceptedQueuedMessages(key: string, turns: RuntimeConversationTurn[]): void {
  const queuedMessages = queuedMessagesByConversation.get(key)
  if (!queuedMessages) return
  const remaining = queuedMessages.filter(
    message =>
      message.status !== 'sending' ||
      message.deliveryMode !== 'message' ||
      !hasStartedTurnForMessage(turns, message.id)
  )
  if (remaining.length === queuedMessages.length) return
  cacheRuntimeConversationQueuedMessagesByKey(key, remaining)
}

export function hasStartedTurnForMessage(
  turns: RuntimeConversationTurn[],
  messageId: string
): boolean {
  return turns.some(
    turn =>
      turn.id !== null &&
      turn.status !== 'pending' &&
      (turn.clientUserMessageId === messageId ||
        turn.items.some(
          item =>
            item.type === 'user_message' && item.id === messageId && !item.message.runtimeGuidance
        ))
  )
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

export function evictRuntimeConversationKey(key: string): void {
  cancelPendingStreamingNotification(key)
  cancelTerminalConversationEviction(key)
  turnsByConversation.delete(key)
  transcriptAuthorityByConversation.delete(key)
  pendingTerminalTranscripts.delete(key)
  projectedMessagesByConversation.delete(key)
  metadataByConversation.delete(key)
  goalSnapshotVersionsByConversation.delete(key)
  hydrationByConversation.delete(key)
  queuedMessagesByConversation.delete(key)
  queuedMessagesPausedByConversation.delete(key)
  interruptedGuidanceIdsByConversation.delete(key)
  evictConversationViewport(key)
}

export function markRuntimeConversationArchived(key: string): void {
  archivedConversationKeys.add(key)
}

export function isRuntimeConversationArchived(address: RuntimeTaskAddress): boolean {
  return archivedConversationKeys.has(runtimeConversationKey(address))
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
  pendingStreamingNotifications.forEach(cancel => cancel())
  terminalConversationEvictionTimers.forEach(timer => globalThis.clearTimeout(timer))
  for (const entries of conversationMaps()) {
    entries.clear()
  }
  canonicalDeviceIdByAlias.clear()
  archivedConversationKeys.clear()
  revisionByValue = new WeakMap()
  nextRevision = 1
  clearConversationViewportCache()
}

export function cancelPendingStreamingNotification(key: string): void {
  const cancel = pendingStreamingNotifications.get(key)
  if (!cancel) return
  pendingStreamingNotifications.delete(key)
  cancel()
}

export function scheduleTerminalConversationEviction(key: string): void {
  cancelTerminalConversationEviction(key)
  if (!canEvictTerminalConversation(key)) return
  const timer = globalThis.setTimeout(() => {
    terminalConversationEvictionTimers.delete(key)
    if (!canEvictTerminalConversation(key)) return
    evictRuntimeConversationKey(key)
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
    !turns.some(turn => turn.status === 'pending' || turn.status === 'streaming')
  )
}

export function cancelTerminalConversationEviction(key: string): void {
  const timer = terminalConversationEvictionTimers.get(key)
  if (timer === undefined) return
  globalThis.clearTimeout(timer)
  terminalConversationEvictionTimers.delete(key)
}

export function cacheBoundedEntry<T>(
  entries: Map<string, T>,
  key: string,
  value: T,
  onEvict?: (key: string) => void
): void {
  if (typeof value === 'object' && value !== null) revisionByValue.set(value, nextRevision++)
  entries.delete(key)
  entries.set(key, value)
  while (entries.size > MAX_CONVERSATION_CACHE_ENTRIES) {
    const oldestKey = entries.keys().next().value
    if (oldestKey === undefined) return
    onEvict?.(oldestKey)
    entries.delete(oldestKey)
  }
}
