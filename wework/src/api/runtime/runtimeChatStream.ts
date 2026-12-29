import { deferRuntimeDiagnostic, logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import type { ChatCancelAck, ChatCancelPayload, ChatGuideAck, ChatGuidePayload } from '@/types/api'
import type { ChatStreamHandlers } from '@/stream/chatStream'
import type { LocalExecutorEvent } from '@/desktop/localExecutor'
import { publishProjectSpaceTaskBindingChanged } from '@/features/todo/projectSpaceSelection'
import { observeRuntimePluginInvocation } from '@/features/plugins/pluginInvocationTelemetry'
import {
  isRuntimeChatStreamDebugEnabled,
  measureRuntimeStreamEvent,
} from '@/stream/runtimeStreamDiagnostics'
import {
  createResponseApiStreamState,
  decodeResponseApiPayload,
  emitDecodedResponseApiEvent,
  handlesResponseApiEvent,
  RESPONSE_API_STREAM_EVENTS,
} from '@/stream/responseApiStream'

interface RuntimeChatStreamDeps {
  subscribe: (handler: (event: LocalExecutorEvent) => void) => Promise<() => void>
  request: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}

let nextRuntimeChatStreamSubscriptionId = 1
let activeRuntimeChatStreamSubscriptions = 0
const STREAM_EVENT_BATCH_INTERVAL_MS = 16
export const E2E_DROPPED_RUNTIME_EVENTS_KEY = '__WEWORK_E2E_DROPPED_RUNTIME_EVENTS__'
export const E2E_DROPPED_RUNTIME_EVENT_COUNTS_KEY = '__WEWORK_E2E_DROPPED_RUNTIME_EVENT_COUNTS__'
export const E2E_RUNTIME_EVENT_DISPATCHERS_KEY = '__WEWORK_E2E_RUNTIME_EVENT_DISPATCHERS__'
export const E2E_RUNTIME_EVENT_LISTENERS_KEY = '__WEWORK_E2E_RUNTIME_EVENT_LISTENERS__'

export function createRuntimeChatStream(deps: RuntimeChatStreamDeps) {
  type SubscriptionEntry = [
    number,
    {
      handlers: ChatStreamHandlers
      state: ReturnType<typeof createResponseApiStreamState>
      eventCount: number
      textDeltaCount: number
    },
  ]
  const subscriptions = new Map<SubscriptionEntry[0], SubscriptionEntry[1]>()
  let subscriptionSnapshot: SubscriptionEntry[] | undefined
  let nativeCleanup: (() => void) | null = null
  let nativeSubscribePromise: Promise<void> | null = null
  let batchDeadline = 0
  let pendingStreamEvent: LocalExecutorEvent | null = null
  let streamEventFlushTimer: ReturnType<typeof globalThis.setTimeout> | null = null

  function processNativeEvent(event: LocalExecutorEvent): void {
    if (shouldDropRuntimeEventForE2E(event.event)) return
    if (import.meta.env.VITE_WEWORK_E2E === 'true') {
      const root = globalThis as typeof globalThis & {
        [E2E_RUNTIME_EVENT_LISTENERS_KEY]?: Set<(event: LocalExecutorEvent) => void>
      }
      for (const listener of [...(root[E2E_RUNTIME_EVENT_LISTENERS_KEY] ?? [])]) {
        try {
          listener(event)
        } catch (error) {
          console.error('[Wework] E2E runtime event listener failed', {
            event: event.event,
            error,
          })
        }
      }
    }
    if (event.event === 'project.task.linked' || event.event === 'project.task.unlinked') {
      const { deviceId, taskId, projectId, projectStore, itemId } = event.payload
      if (
        typeof deviceId === 'string' &&
        typeof taskId === 'string' &&
        typeof projectId === 'string' &&
        (projectStore === 'local' || projectStore === 'backend') &&
        typeof itemId === 'string'
      ) {
        const selected = asRecord(event.payload.selectedProject)
        publishProjectSpaceTaskBindingChanged({
          type: event.event === 'project.task.linked' ? 'bound' : 'unbound',
          task: { deviceId, taskId },
          project: { projectStore, projectId },
          itemId,
          ...(event.event === 'project.task.unlinked' &&
          projectStore === 'backend' &&
          event.payload.restorationFailed === true
            ? { restorationFailed: true }
            : {}),
          ...(typeof selected.projectId === 'string' &&
          (selected.projectStore === 'local' || selected.projectStore === 'backend')
            ? {
                selectedProject: {
                  projectId: selected.projectId,
                  projectStore: selected.projectStore,
                },
              }
            : {}),
        })
      }
      return
    }
    try {
      observeRuntimePluginInvocation(event)
    } catch {
      // Telemetry must never prevent a runtime event from reaching the chat UI.
    }
    if (import.meta.env.DEV && event.event === 'runtime.plan.updated') {
      console.warn('[Wework] Runtime task plan event received', {
        taskId: stringField(asRecord(event.payload), 'taskId') ?? null,
        deviceId: stringField(asRecord(event.payload), 'deviceId') ?? null,
      })
    }
    // A handler can subscribe or unsubscribe during delivery. Preserve the
    // listeners that were present when this event started.
    const subscriptionEntries = (subscriptionSnapshot ??= [...subscriptions])
    const debugEnabled = isRuntimeChatStreamDebugEnabled()
    if (debugEnabled) logRuntimeChatStreamNativeEvent(event, subscriptionEntries)
    if (
      (debugEnabled || import.meta.env.VITE_WEWORK_E2E === 'true') &&
      shouldLogRuntimeChatStreamEvent(event.event)
    ) {
      const matchedSubscriptionCount = subscriptionEntries.filter(
        ([, { handlers }]) =>
          isLocalExecutorEventInScope(event, handlers.scope) &&
          handlesResponseApiEvent(handlers, event.event)
      ).length
      logRuntimeChatTerminalEvent(event, matchedSubscriptionCount, subscriptionEntries.length)
    }
    let decodedPayload: ReturnType<typeof decodeResponseApiPayload> | undefined
    for (const [subscriptionId, subscription] of subscriptionEntries) {
      if (event.event === 'wework.notification.created') {
        const { id, stored, standInStartFailure } = event.payload
        const { userId, itemTitle, code, url } = asRecord(standInStartFailure)
        subscription.handlers.onWeworkNotification?.(
          typeof id === 'string'
            ? {
                id,
                stored: stored !== false,
                standInStartFailure:
                  typeof userId === 'number' &&
                  typeof itemTitle === 'string' &&
                  typeof code === 'string' &&
                  typeof url === 'string'
                    ? { userId, itemTitle, code, url }
                    : undefined,
              }
            : undefined
        )
        continue
      }
      if (event.event === 'wework.issue.assignments.changed') {
        if (typeof event.payload.userId === 'number') {
          subscription.handlers.onIssueAssignmentsChanged?.(event.payload.userId)
        }
        continue
      }
      if (event.event === 'wework.issue.shared') {
        const { id, userId, title, body, url } = event.payload
        if (
          typeof id === 'string' &&
          typeof userId === 'number' &&
          typeof title === 'string' &&
          typeof body === 'string' &&
          typeof url === 'string'
        ) {
          subscription.handlers.onIssueShared?.({ id, userId, title, body, url })
        }
        continue
      }
      if (event.event === 'project.task.assigned') {
        const payload = projectTaskAssignedPayload(event.payload)
        if (payload) subscription.handlers.onProjectTaskAssigned?.(payload)
        continue
      }
      if (event.event === 'executor.event_lagged') {
        const payload = runtimeEventLaggedPayload(event.payload)
        if (import.meta.env.VITE_WEWORK_E2E === 'true') {
          console.debug('[Wework] Runtime lag recovery dispatch', {
            sequence: event.sequence,
            subscriptionId,
            validPayload: payload !== null,
            hasRecoveryHandler: Boolean(subscription.handlers.onRuntimeEventLagged),
          })
        }
        if (payload) subscription.handlers.onRuntimeEventLagged?.(payload)
        continue
      }
      if (event.event === 'executor.runtime_replaced') {
        const payload = runtimeTransportReplacedPayload(event.payload)
        if (payload) {
          subscription.state = createResponseApiStreamState()
          subscription.handlers.onRuntimeTransportReplaced?.(payload)
        }
        continue
      }
      const inScope = isLocalExecutorEventInScope(event, subscription.handlers.scope)
      if (!inScope) continue
      subscription.eventCount += 1
      if (event.event === 'response.output_text.delta') {
        subscription.textDeltaCount += 1
      }
      if (debugEnabled)
        logRuntimeChatStreamEvent(
          subscriptionId,
          event,
          subscription.eventCount,
          subscription.textDeltaCount
        )
      if (!handlesResponseApiEvent(subscription.handlers, event.event)) continue
      const measureHandler = import.meta.env.VITE_WEWORK_E2E === 'true'
      const startedAt = measureHandler ? performance.now() : 0
      try {
        measureRuntimeStreamEvent(event.event, () => {
          emitDecodedResponseApiEvent(
            subscription.handlers,
            event.event,
            (decodedPayload ??= decodeResponseApiPayload(event.payload)),
            subscription.state,
            { isDevelopment: import.meta.env.DEV }
          )
        })
      } catch (error) {
        console.error('[Wework] Runtime chat stream handler failed', {
          event: event.event,
          subscriptionId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        })
      } finally {
        if (measureHandler) {
          const durationMs = performance.now() - startedAt
          if (durationMs >= 16) {
            deferRuntimeDiagnostic(
              event.event === 'runtime.turn.updated'
                ? 'runtime-slow-turn-handler'
                : event.event === 'response.created'
                  ? 'runtime-slow-response-created-handler'
                  : 'runtime-slow-stream-handler',
              {
                event: event.event,
                startedAt,
                sequence: event.sequence,
                subscriptionId,
                durationMs,
                handlers: Object.keys(subscription.handlers).filter(
                  key =>
                    typeof subscription.handlers[key as keyof ChatStreamHandlers] === 'function'
                ),
              }
            )
          }
        }
      }
    }
  }

  function flushPendingStreamEvent(): void {
    batchDeadline = 0
    if (streamEventFlushTimer !== null) {
      globalThis.clearTimeout(streamEventFlushTimer)
      streamEventFlushTimer = null
    }
    const event = pendingStreamEvent
    pendingStreamEvent = null
    if (event) processNativeEvent(event)
  }

  function handleNativeEvent(event: LocalExecutorEvent): void {
    measureRuntimeStreamEvent(event.event, () => queueNativeEvent(event), 'native')
  }

  function queueNativeEvent(event: LocalExecutorEvent): void {
    if (!isBatchableRuntimeStreamEvent(event)) {
      const measureTurn =
        import.meta.env.VITE_WEWORK_E2E === 'true' && event.event === 'runtime.turn.updated'
      const pendingEvent = measureTurn ? pendingStreamEvent?.event : undefined
      const startedAt = measureTurn ? performance.now() : 0
      flushPendingStreamEvent()
      const flushedAt = measureTurn ? performance.now() : 0
      processNativeEvent(event)
      if (measureTurn) {
        const endedAt = performance.now()
        if (endedAt - startedAt >= 50) {
          deferRuntimeDiagnostic('runtime-slow-native-turn', {
            sequence: event.sequence,
            pendingEvent,
            flushMs: flushedAt - startedAt,
            dispatchMs: endedAt - flushedAt,
          })
        }
      }
      return
    }

    const remaining = batchDeadline - performance.now()
    if (remaining <= 0) {
      flushPendingStreamEvent()
      processNativeEvent(event)
      batchDeadline = performance.now() + STREAM_EVENT_BATCH_INTERVAL_MS
      return
    }

    if (!pendingStreamEvent) {
      pendingStreamEvent = event
      streamEventFlushTimer = globalThis.setTimeout(flushPendingStreamEvent, remaining)
      return
    }

    const merged = mergeBatchableRuntimeStreamEvents(pendingStreamEvent, event)
    if (merged) {
      pendingStreamEvent = merged
      return
    }

    flushPendingStreamEvent()
    processNativeEvent(event)
    batchDeadline = performance.now() + STREAM_EVENT_BATCH_INTERVAL_MS
  }

  function ensureNativeListener(): void {
    if (nativeCleanup || nativeSubscribePromise) return
    nativeSubscribePromise = Promise.resolve(deps.subscribe(handleNativeEvent))
      .then(unlisten => {
        nativeSubscribePromise = null
        nativeCleanup = unlisten
        logRuntimeChatStreamNativeSubscription('native-listener-ready')
      })
      .catch(error => {
        nativeSubscribePromise = null
        console.error(
          '[Wework] Runtime chat stream native listener failed',
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
            activeSubscriptions: activeRuntimeChatStreamSubscriptions,
          })
        )
        logRuntimeChatStreamNativeSubscription('native-listener-failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
  }

  if (import.meta.env.VITE_WEWORK_E2E === 'true') {
    const root = globalThis as typeof globalThis & {
      [E2E_RUNTIME_EVENT_DISPATCHERS_KEY]?: Set<(event: LocalExecutorEvent) => void>
    }
    root[E2E_RUNTIME_EVENT_DISPATCHERS_KEY] ??= new Set()
    root[E2E_RUNTIME_EVENT_DISPATCHERS_KEY].add(processNativeEvent)
  }

  // Start listening before a task pane exists. Local task creation and the
  // first tool event can otherwise race the pane's asynchronous subscription.
  ensureNativeListener()

  return {
    sendGuidance(payload: ChatGuidePayload): Promise<ChatGuideAck> {
      return deps.request<ChatGuideAck>(
        'runtime.tasks.guidance',
        payload as unknown as Record<string, unknown>
      )
    },
    cancelStream(payload: ChatCancelPayload): Promise<ChatCancelAck> {
      return deps.request<ChatCancelAck>(
        'runtime.tasks.cancel',
        payload as unknown as Record<string, unknown>
      )
    },
    subscribe(handlers: ChatStreamHandlers): () => void {
      if (!hasLocalExecutorResponseHandlers(handlers)) {
        return () => undefined
      }
      flushPendingStreamEvent()
      const subscriptionId = nextRuntimeChatStreamSubscriptionId++
      let released = false
      const subscription = {
        handlers,
        state: createResponseApiStreamState(),
        eventCount: 0,
        textDeltaCount: 0,
      }
      subscriptions.set(subscriptionId, subscription)
      subscriptionSnapshot = undefined
      activeRuntimeChatStreamSubscriptions += 1
      logRuntimeChatStreamSubscription('subscribed', subscriptionId, {
        activeSubscriptions: activeRuntimeChatStreamSubscriptions,
        ...streamScopeDebug(handlers.scope),
      })
      // Retry setup if the eager native subscription failed.
      ensureNativeListener()

      return () => {
        if (released) return
        released = true
        flushPendingStreamEvent()
        subscriptions.delete(subscriptionId)
        subscriptionSnapshot = undefined
        activeRuntimeChatStreamSubscriptions = Math.max(0, activeRuntimeChatStreamSubscriptions - 1)
        logRuntimeChatStreamSubscription('unsubscribed', subscriptionId, {
          activeSubscriptions: activeRuntimeChatStreamSubscriptions,
          eventCount: subscription.eventCount,
          textDeltaCount: subscription.textDeltaCount,
          ...streamScopeDebug(subscription.handlers.scope),
        })
      }
    },
  }
}

function shouldDropRuntimeEventForE2E(eventName: string): boolean {
  if (import.meta.env.VITE_WEWORK_E2E !== 'true') return false
  const root = globalThis as typeof globalThis & {
    [E2E_DROPPED_RUNTIME_EVENTS_KEY]?: string[]
    [E2E_DROPPED_RUNTIME_EVENT_COUNTS_KEY]?: Record<string, number>
  }
  const droppedEvents = root[E2E_DROPPED_RUNTIME_EVENTS_KEY]
  const index = droppedEvents?.indexOf(eventName) ?? -1
  if (!droppedEvents || index < 0) return false
  droppedEvents.splice(index, 1)
  const counts = (root[E2E_DROPPED_RUNTIME_EVENT_COUNTS_KEY] ??= {})
  counts[eventName] = (counts[eventName] ?? 0) + 1
  return true
}

function logRuntimeChatTerminalEvent(
  event: LocalExecutorEvent,
  matchedSubscriptionCount: number,
  subscriptionCount: number
): void {
  const payload = asRecord(event.payload)
  logRuntimeTaskCreateStage('runtime-terminal-received', {
    event: event.event,
    sequence: event.sequence ?? null,
    taskId: stringField(payload, 'taskId') ?? null,
    subtaskId: stringField(payload, 'subtaskId') ?? null,
    deviceId: stringField(payload, 'deviceId') ?? null,
    subscriptionCount,
    matchedSubscriptionCount,
  })
}

function isBatchableRuntimeStreamEvent(event: LocalExecutorEvent): boolean {
  return (
    isRuntimeTextDeltaEvent(event) ||
    isRuntimeBlockContentDeltaEvent(event) ||
    isRuntimeBlockContentSnapshotEvent(event)
  )
}

function mergeBatchableRuntimeStreamEvents(
  current: LocalExecutorEvent,
  next: LocalExecutorEvent
): LocalExecutorEvent | null {
  if (isRuntimeTextDeltaEvent(current) && isRuntimeTextDeltaEvent(next)) {
    return mergeRuntimeTextDeltaEvents(current, next)
  }
  if (isRuntimeBlockContentDeltaEvent(current) && isRuntimeBlockContentDeltaEvent(next)) {
    return mergeRuntimeBlockContentDeltas(current, next)
  }
  if (isRuntimeBlockContentSnapshotEvent(current) && isRuntimeBlockContentSnapshotEvent(next)) {
    return mergeRuntimeBlockContentSnapshots(current, next)
  }
  return null
}

function isRuntimeTextDeltaEvent(event: LocalExecutorEvent): boolean {
  return event.event === 'response.output_text.delta' || event.event === 'response.refusal.delta'
}

function mergeRuntimeTextDeltaEvents(
  current: LocalExecutorEvent,
  next: LocalExecutorEvent
): LocalExecutorEvent | null {
  if (current.event !== next.event) return null
  const currentPayload = asRecord(current.payload)
  const nextPayload = asRecord(next.payload)
  const currentData = asRecord(currentPayload.data)
  const nextData = asRecord(nextPayload.data)
  if (
    !sameRuntimeEventAddress(currentPayload, nextPayload) ||
    !sameRuntimeTextDeltaIdentity(currentData, nextData)
  ) {
    return null
  }

  const currentDelta = stringField(currentData, 'delta')
  const nextDelta = stringField(nextData, 'delta')
  if (currentDelta === undefined || nextDelta === undefined) return null
  const currentOffset = runtimeTextDeltaOffset(currentPayload, currentData)
  const nextOffset = runtimeTextDeltaOffset(nextPayload, nextData)
  if (
    (currentOffset === undefined) !== (nextOffset === undefined) ||
    (currentOffset !== undefined && nextOffset !== currentOffset + currentDelta.length)
  ) {
    return null
  }

  return {
    event: current.event,
    payload: {
      ...currentPayload,
      ...nextPayload,
      data: {
        ...currentData,
        ...nextData,
        delta: `${currentDelta}${nextDelta}`,
        ...(currentOffset !== undefined && { offset: currentOffset }),
      },
      ...(currentOffset !== undefined && { offset: currentOffset }),
    },
  }
}

function sameRuntimeTextDeltaIdentity(
  currentData: Record<string, unknown>,
  nextData: Record<string, unknown>
): boolean {
  return (
    (currentData.itemId ?? currentData.item_id) === (nextData.itemId ?? nextData.item_id) &&
    (currentData.outputIndex ?? currentData.output_index) ===
      (nextData.outputIndex ?? nextData.output_index) &&
    (currentData.contentIndex ?? currentData.content_index) ===
      (nextData.contentIndex ?? nextData.content_index)
  )
}

function isRuntimeBlockContentDeltaEvent(event: LocalExecutorEvent): boolean {
  if (event.event !== 'response.block.updated') return false
  const data = asRecord(asRecord(event.payload).data)
  if (Object.keys(asRecord(data.block)).length > 0) return false
  const updates = asRecord(data.updates)
  if (typeof (updates.contentDelta ?? updates.content_delta) !== 'string') return false
  if (updates.status !== undefined && updates.status !== 'streaming') return false
  return Object.keys(updates).every(
    key => key === 'contentDelta' || key === 'content_delta' || key === 'status'
  )
}

function mergeRuntimeBlockContentDeltas(
  current: LocalExecutorEvent,
  next: LocalExecutorEvent
): LocalExecutorEvent | null {
  const currentPayload = asRecord(current.payload)
  const nextPayload = asRecord(next.payload)
  const currentData = asRecord(currentPayload.data)
  const nextData = asRecord(nextPayload.data)
  if (
    !sameRuntimeEventAddress(currentPayload, nextPayload) ||
    (currentData.blockId ?? currentData.block_id) !== (nextData.blockId ?? nextData.block_id)
  ) {
    return null
  }
  const currentUpdates = asRecord(currentData.updates)
  const nextUpdates = asRecord(nextData.updates)
  const currentDelta =
    stringField(currentUpdates, 'contentDelta') ?? stringField(currentUpdates, 'content_delta')
  const nextDelta =
    stringField(nextUpdates, 'contentDelta') ?? stringField(nextUpdates, 'content_delta')
  if (currentDelta === undefined || nextDelta === undefined) return null
  const deltaKey =
    'contentDelta' in currentUpdates || 'contentDelta' in nextUpdates
      ? 'contentDelta'
      : 'content_delta'
  return {
    event: current.event,
    payload: {
      ...currentPayload,
      ...nextPayload,
      data: {
        ...currentData,
        ...nextData,
        updates: {
          ...currentUpdates,
          ...nextUpdates,
          [deltaKey]: `${currentDelta}${nextDelta}`,
        },
      },
    },
  }
}

function isRuntimeBlockContentSnapshotEvent(event: LocalExecutorEvent): boolean {
  if (event.event !== 'response.block.updated') return false
  const data = asRecord(asRecord(event.payload).data)
  if (Object.keys(asRecord(data.block)).length > 0) return false
  const updates = asRecord(data.updates)
  if (typeof updates.content !== 'string') return false
  if (updates.status !== undefined && updates.status !== 'streaming') return false
  return Object.keys(updates).every(key => key === 'content' || key === 'status')
}

function mergeRuntimeBlockContentSnapshots(
  current: LocalExecutorEvent,
  next: LocalExecutorEvent
): LocalExecutorEvent | null {
  const currentPayload = asRecord(current.payload)
  const nextPayload = asRecord(next.payload)
  const currentData = asRecord(currentPayload.data)
  const nextData = asRecord(nextPayload.data)
  if (!sameRuntimeEventAddress(currentPayload, nextPayload)) return null
  if ((currentData.blockId ?? currentData.block_id) !== (nextData.blockId ?? nextData.block_id)) {
    return null
  }
  if (asRecord(currentData.updates).status !== asRecord(nextData.updates).status) return null
  return next
}

function sameRuntimeEventAddress(
  currentPayload: Record<string, unknown>,
  nextPayload: Record<string, unknown>
): boolean {
  return (
    currentPayload.taskId === nextPayload.taskId &&
    currentPayload.subtaskId === nextPayload.subtaskId &&
    currentPayload.deviceId === nextPayload.deviceId
  )
}

function runtimeTextDeltaOffset(
  payload: Record<string, unknown>,
  data: Record<string, unknown>
): number | undefined {
  const value = payload.offset ?? data.offset
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function hasLocalExecutorResponseHandlers(handlers: ChatStreamHandlers): boolean {
  return Boolean(
    handlers.onChatStart ||
    handlers.onChatChunk ||
    handlers.onChatDone ||
    handlers.onChatError ||
    handlers.onChatRecovered ||
    handlers.onBlockCreated ||
    handlers.onBlockUpdated ||
    handlers.onSubagentActivity ||
    handlers.onRuntimeTaskTitleUpdated ||
    handlers.onRuntimeWorkChanged ||
    handlers.onRuntimeMessageSequenceChanged ||
    handlers.onRuntimeGoalUpdated ||
    handlers.onRuntimeGoalCleared ||
    handlers.onRuntimeSupervisorUpdated ||
    handlers.onRuntimeTaskHandoff ||
    handlers.onRuntimeTurnUpdated ||
    handlers.onRuntimePlanUpdated ||
    handlers.onGuidanceApplied ||
    handlers.onRuntimeEventLagged ||
    handlers.onRuntimeTransportReplaced ||
    handlers.onProjectTaskAssigned ||
    handlers.onIssueShared ||
    handlers.onIssueAssignmentsChanged ||
    handlers.onWeworkNotification
  )
}

function runtimeEventLaggedPayload(value: unknown): { skipped: number } | null {
  const payload = asRecord(value)
  const skipped = payload.skipped
  return typeof skipped === 'number' && Number.isFinite(skipped) && skipped >= 0
    ? { skipped }
    : null
}

function projectTaskAssignedPayload(
  payload: Record<string, unknown>
): Parameters<NonNullable<ChatStreamHandlers['onProjectTaskAssigned']>>[0] | null {
  const projectId = stringField(payload, 'projectId')
  const projectName = stringField(payload, 'projectName')
  const itemId = stringField(payload, 'itemId')
  const itemTitle = stringField(payload, 'itemTitle')
  // The server names the acting member "actorName" for every notification kind.
  const assignerName = stringField(payload, 'actorName')
  if (!projectId || !itemId || !itemTitle || !assignerName) return null
  return {
    projectId,
    projectName: projectName ?? '',
    itemId,
    itemTitle,
    assignerName,
    ...(payload.projectStore === 'local' || payload.projectStore === 'backend'
      ? { projectStore: payload.projectStore }
      : {}),
    ...(stringField(payload, 'assignmentId')
      ? { assignmentId: stringField(payload, 'assignmentId')! }
      : {}),
    ...(stringField(payload, 'recipientUserId')
      ? { recipientUserId: stringField(payload, 'recipientUserId')! }
      : {}),
  }
}

function runtimeTransportReplacedPayload(
  value: unknown
): { previousRuntimeInstanceId: string; runtimeInstanceId: string } | null {
  const payload = asRecord(value)
  const previousRuntimeInstanceId = stringField(payload, 'previousRuntimeInstanceId')
  const runtimeInstanceId = stringField(payload, 'runtimeInstanceId')
  if (!previousRuntimeInstanceId || !runtimeInstanceId) return null
  return { previousRuntimeInstanceId, runtimeInstanceId }
}

function streamScopeDebug(scope: ChatStreamHandlers['scope']): Record<string, unknown> {
  return {
    scopeTaskId: scope?.taskId ?? null,
    scopeDeviceId: scope?.deviceId ?? null,
  }
}

function logRuntimeChatStreamSubscription(
  action: string,
  subscriptionId: number,
  details: Record<string, unknown>
): void {
  if (import.meta.env.VITE_WEWORK_E2E === 'true') {
    logRuntimeTaskCreateStage('runtime-stream-subscription', { action, subscriptionId, ...details })
    return
  }
  if (!isRuntimeChatStreamDebugEnabled()) return
  console.debug('[Wework] Runtime chat stream subscription', {
    action,
    subscriptionId,
    ...details,
  })
}

function logRuntimeChatStreamNativeSubscription(
  action: string,
  details: Record<string, unknown> = {}
): void {
  if (import.meta.env.VITE_WEWORK_E2E === 'true') {
    logRuntimeTaskCreateStage('runtime-stream-native-subscription', { action, ...details })
    return
  }
  if (!isRuntimeChatStreamDebugEnabled()) return
  console.debug('[Wework] Runtime chat stream native subscription', {
    action,
    activeSubscriptions: activeRuntimeChatStreamSubscriptions,
    ...details,
  })
}

function logRuntimeChatStreamEvent(
  subscriptionId: number,
  event: LocalExecutorEvent,
  eventCount: number,
  textDeltaCount: number
): void {
  const payload = asRecord(event.payload)
  const data = asRecord(payload.data)
  const updates = asRecord(data.updates)
  const contentDelta = stringField(updates, 'contentDelta') ?? stringField(updates, 'content_delta')
  console.debug('[Wework] Runtime chat stream event', {
    subscriptionId,
    activeSubscriptions: activeRuntimeChatStreamSubscriptions,
    sequence: event.sequence,
    event: event.event,
    mapped: isMappedResponseApiEvent(event.event),
    eventCount,
    textDeltaCount,
    taskId: stringField(payload, 'taskId'),
    subtaskId: stringField(payload, 'subtaskId'),
    deviceId: stringField(payload, 'deviceId'),
    deltaLength: typeof data.delta === 'string' ? data.delta.length : undefined,
    offset: typeof data.offset === 'number' ? data.offset : undefined,
    blockId: stringField(data, 'blockId') ?? stringField(data, 'block_id'),
    contentDeltaLength: contentDelta?.length,
    contentDeltaFingerprint: contentDelta ? textFingerprint(contentDelta) : undefined,
  })
}

function logRuntimeChatStreamNativeEvent(
  event: LocalExecutorEvent,
  subscriptions: Array<
    [
      number,
      {
        handlers: ChatStreamHandlers
      },
    ]
  >
): void {
  const payload = asRecord(event.payload)
  const data = asRecord(payload.data)
  const updates = asRecord(data.updates)
  const contentDelta = stringField(updates, 'contentDelta') ?? stringField(updates, 'content_delta')
  logRuntimeTaskCreateStage('runtime-stream-native-event', {
    sequence: event.sequence,
    event: event.event,
    taskId: stringField(payload, 'taskId'),
    subtaskId: stringField(payload, 'subtaskId'),
    deviceId: stringField(payload, 'deviceId'),
    blockId: stringField(data, 'blockId') ?? stringField(data, 'block_id'),
    blockType: stringField(asRecord(data.block), 'type'),
    replacesItemId: stringField(data, 'replacesItemId'),
    itemId: stringField(data, 'itemId'),
    contentDeltaLength: contentDelta?.length,
    contentDeltaFingerprint: contentDelta ? textFingerprint(contentDelta) : undefined,
    matchingSubscriptionIds: subscriptions
      .filter(([, subscription]) => isLocalExecutorEventInScope(event, subscription.handlers.scope))
      .map(([subscriptionId]) => subscriptionId),
  })
}

function textFingerprint(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function isLocalExecutorEventInScope(
  event: LocalExecutorEvent,
  scope: ChatStreamHandlers['scope']
): boolean {
  if (!scope?.taskId) return true
  const payload = asRecord(event.payload)
  const taskId = stringField(payload, 'taskId')
  if (taskId && taskId !== scope.taskId) return false
  const deviceId = stringField(payload, 'deviceId')
  if (scope.deviceId && deviceId && deviceId !== scope.deviceId) return false
  return true
}

function shouldLogRuntimeChatStreamEvent(eventName: string): boolean {
  return (
    eventName === 'response.completed' ||
    eventName === 'response.failed' ||
    eventName === 'response.incomplete' ||
    eventName === 'error'
  )
}

function isMappedResponseApiEvent(eventName: string): boolean {
  return (RESPONSE_API_STREAM_EVENTS as readonly string[]).includes(eventName)
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}
