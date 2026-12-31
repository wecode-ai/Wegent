import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import { scheduleDeferredLoad } from '@/lib/scheduleDeferredLoad'
import type { ChatStreamHandlers } from '@/stream/chatStream'
import type { WorkbenchServices } from './workbenchServices'
import { getRuntimeConversationTurns } from './runtimeConversationCache'
import {
  createRuntimeConversationStreamHandlers,
  type RuntimeConversationStreamHandlers,
} from './runtimePaneMessages'
import {
  recoverMetricTask,
  resetStreamMetrics,
  settleMetricTurn,
} from './runtimeStreamTokenMetrics'

interface Registration {
  active: boolean
  chatStream: WorkbenchServices['chatStream']
  handlers: RuntimeConversationStreamHandlers
  order: number
}

interface Coordinator {
  registrations: Map<symbol, Registration>
  preferred: Registration | null
  activeCount: number
  nextOrder: number
  sourceStream: WorkbenchServices['chatStream'] | null
  unsubscribe: (() => void) | null
}

const coordinator: Coordinator = {
  registrations: new Map(),
  preferred: null,
  activeCount: 0,
  nextOrder: 1,
  sourceStream: null,
  unsubscribe: null,
}

export interface RuntimeConversationStreamRegistration {
  (): void
  update(
    chatStream: WorkbenchServices['chatStream'],
    handlers: RuntimeConversationStreamHandlers,
    active: boolean
  ): void
}

export function registerRuntimeConversationStream(
  chatStream: WorkbenchServices['chatStream'],
  handlers: RuntimeConversationStreamHandlers,
  active: boolean
): RuntimeConversationStreamRegistration {
  const token = Symbol('runtime-conversation-stream-registration')
  coordinator.registrations.set(token, {
    active,
    chatStream,
    handlers,
    order: coordinator.nextOrder++,
  })
  if (active) coordinator.activeCount++
  ensureSubscription()
  logCoordinatorStage('registered')
  const unregister = () => {
    const registration = coordinator.registrations.get(token)
    if (!registration) return
    if (registration.active) coordinator.activeCount--
    coordinator.registrations.delete(token)
    ensureSubscription()
    logCoordinatorStage('unregistered')
  }
  return Object.assign(unregister, {
    update(
      nextStream: WorkbenchServices['chatStream'],
      nextHandlers: RuntimeConversationStreamHandlers,
      nextActive: boolean
    ) {
      const registration = coordinator.registrations.get(token)
      if (!registration) return
      registration.handlers = nextHandlers
      if (registration.chatStream === nextStream && registration.active === nextActive) return
      if (registration.active !== nextActive) coordinator.activeCount += nextActive ? 1 : -1
      registration.chatStream = nextStream
      registration.active = nextActive
      // Metadata updates retain both provider order and the existing parser subscription.
      ensureSubscription()
    },
  })
}

function ensureSubscription(): void {
  const source = preferredRegistration()
  coordinator.preferred = source
  if (coordinator.unsubscribe && coordinator.sourceStream === source?.chatStream) return
  disposeSubscription()
  if (!source) return
  coordinator.sourceStream = source.chatStream
  coordinator.unsubscribe = source.chatStream.subscribe(createDelegatingHandlers(coordinator))
}

function disposeSubscription(): void {
  if (coordinator.unsubscribe) {
    coordinator.unsubscribe()
    resetStreamMetrics()
  }
  coordinator.unsubscribe = null
  coordinator.sourceStream = null
}

function preferredRegistration(): Registration | null {
  let selected: Registration | null = null
  for (const registration of coordinator.registrations.values()) {
    if (selected && Number(selected.active) > Number(registration.active)) {
      continue
    }
    if (
      selected &&
      selected.active === registration.active &&
      selected.order > registration.order
    ) {
      continue
    }
    selected = registration
  }
  return selected
}

function activeHandlers(coordinator: Coordinator): RuntimeConversationStreamHandlers | undefined {
  const source = coordinator.preferred
  return source?.active ? source.handlers : undefined
}

function createDelegatingHandlers(coordinator: Coordinator): ChatStreamHandlers {
  const handlers = {
    getTurns: getRuntimeConversationTurns,
    onMessageAction: (...args) => activeHandlers(coordinator)?.onMessageAction(...args),
    onGuidanceApplied: (...args) => activeHandlers(coordinator)?.onGuidanceApplied?.(...args),
    onAssistantStart: (...args) => activeHandlers(coordinator)?.onAssistantStart?.(...args),
    onAssistantFirstToken: (...args) =>
      activeHandlers(coordinator)?.onAssistantFirstToken?.(...args),
    onAssistantOutputDelta: (...args) =>
      activeHandlers(coordinator)?.onAssistantOutputDelta?.(...args),
    onAssistantResponseSize: (...args) =>
      activeHandlers(coordinator)?.onAssistantResponseSize?.(...args),
    onAssistantSettled: (...args) => {
      logCoordinatorStage('assistant-settled', { taskId: args[0].taskId, turnId: args[1] })
      settleMetricTurn(args[0], args[1])
      activeHandlers(coordinator)?.onAssistantSettled?.(...args)
    },
    onContextUsageUpdated: (...args) =>
      activeHandlers(coordinator)?.onContextUsageUpdated?.(...args),
    onAssistantUsageUpdated: (...args) =>
      activeHandlers(coordinator)?.onAssistantUsageUpdated?.(...args),
    onAssistantGenerationStarted: (...args) =>
      activeHandlers(coordinator)?.onAssistantGenerationStarted?.(...args),
    onAssistantOutputObserved: (...args) =>
      activeHandlers(coordinator)?.onAssistantOutputObserved?.(...args),
    onAssistantToolSettled: (...args) =>
      activeHandlers(coordinator)?.onAssistantToolSettled?.(...args),
    onSubagentActivity: (...args) => activeHandlers(coordinator)?.onSubagentActivity?.(...args),
    onRuntimeTaskTitleUpdated: (...args) =>
      activeHandlers(coordinator)?.onRuntimeTaskTitleUpdated?.(...args),
    onRuntimeGoalUpdated: (...args) => activeHandlers(coordinator)?.onRuntimeGoalUpdated?.(...args),
    onRuntimeGoalCleared: (...args) => activeHandlers(coordinator)?.onRuntimeGoalCleared?.(...args),
    onRuntimeSupervisorUpdated: (...args) =>
      activeHandlers(coordinator)?.onRuntimeSupervisorUpdated?.(...args),
    onRuntimeTaskHandoff: (...args) => activeHandlers(coordinator)?.onRuntimeTaskHandoff?.(...args),
    onRuntimeTurnUpdated: (...args) => activeHandlers(coordinator)?.onRuntimeTurnUpdated?.(...args),
    onRuntimePlanUpdated: (...args) => activeHandlers(coordinator)?.onRuntimePlanUpdated?.(...args),
    onRuntimeTransportReplaced: (...args) =>
      activeHandlers(coordinator)?.onRuntimeTransportReplaced?.(...args),
    onAssistantRecovered: (...args) => {
      const [address] = args
      activeHandlers(coordinator)?.onAssistantRecovered?.(...args)
      recoverMetricTask(address)
    },
  } satisfies RuntimeConversationStreamHandlers
  return import.meta.env.VITE_WEWORK_E2E === 'true'
    ? profileConversationStarts(handlers)
    : createRuntimeConversationStreamHandlers(handlers)
}

// Use the same renderer clock as executor-turn-delivery-timing. A replay may
// skip some phases, so record only callbacks that actually ran.
function profileConversationStarts(
  handlers: RuntimeConversationStreamHandlers & { getTurns: typeof getRuntimeConversationTurns }
): ChatStreamHandlers {
  let timing: Record<string, number> | undefined
  const stream = createRuntimeConversationStreamHandlers({
    ...handlers,
    onRuntimeTurnUpdated: (...args) => {
      if (timing) timing.routedAt = performance.now()
      handlers.onRuntimeTurnUpdated?.(...args)
    },
    getTurns: address => {
      if (timing) timing.lookupAt = performance.now()
      const turns = handlers.getTurns(address)
      if (timing) timing.lookupEndedAt = performance.now()
      return turns
    },
    onAssistantStart: (...args) => {
      if (timing) timing.assistantAt = performance.now()
      handlers.onAssistantStart?.(...args)
      if (timing) timing.assistantEndedAt = performance.now()
    },
  })
  const dispatch = stream.onRuntimeTurnUpdated
  stream.onRuntimeTurnUpdated = payload => {
    const outer = timing
    const current = payload.status === 'started' ? { startedAt: performance.now() } : undefined
    timing = current
    try {
      dispatch?.(payload)
    } finally {
      timing = outer
      if (current) {
        const endedAt = performance.now()
        if (endedAt - current.startedAt >= 16)
          scheduleDeferredLoad(() =>
            logRuntimeTaskCreateStage('slow-conversation-start', { ...current, endedAt })
          )
      }
    }
  }
  return stream
}

function logCoordinatorStage(action: string, details: Record<string, unknown> = {}): void {
  if (import.meta.env.VITE_WEWORK_E2E !== 'true') return
  logRuntimeTaskCreateStage('runtime-stream-owner', {
    action,
    registrations: coordinator.registrations.size,
    activeRegistrations: coordinator.activeCount,
    sourceOrder: coordinator.preferred?.order ?? null,
    subscribed: coordinator.unsubscribe !== null,
    ...details,
  })
}
