import type { TFunction } from 'i18next'
import { findRuntimeProvider } from '@/providers'
import type { WorkbenchServices } from './workbenchServices'
import type { WorkbenchSessionState } from './workbenchSessionState'
import type { WorkbenchSessionOperations } from './workbenchSessionOperations'
import type { AiGenerationTelemetry } from './aiGenerationTelemetryService'
import type { useWorkbenchDataRefresh } from './useWorkbenchDataRefresh'
import { retainWorkbenchServiceConnections } from './workbenchServiceConnections'
import {
  registerRuntimeConversationStream,
  type RuntimeConversationStreamRegistration,
} from './runtimeConversationStreamCoordinator'
import type { RuntimeConversationStreamHandlers } from './runtimePaneMessages'
import {
  applyRuntimeConversationSubagentActivity,
  setRuntimeConversationTaskPlan,
  settleRuntimeConversationAcceptedMessage,
  settleRuntimeConversationSubagents,
  unmarkRuntimeConversationArchived,
} from './runtimeConversationCache'
import { syncRuntimeGoal } from './runtimeTaskLifecycle/goalSynchronization'
import {
  createRuntimeWorkRefreshQueue,
  mergeRuntimeTaskAddresses,
} from './workbenchDataRefreshHelpers'
import {
  clearArchivedCleanupFailures,
  reportArchivedCleanupFailure,
} from '@/components/settings/archivedConversationsSettingsState'
import { installMainRuntimeWorkChangedListener } from '@/desktop/runtimeWorkSync'
import { publishProjectSpaceTaskBindingChanged } from '@/features/todo/projectSpaceSelection'
import { installLocalWorkspaceOpenListener } from '@/desktop/localWorkspaceOpen'
import { disposeDesktopListener } from '@/desktop/disposeDesktopListener'
import type { RuntimeTaskAddress } from '@/types/api'
import { runtimeConversationKey } from './runtimeConversationCacheStore'
import {
  beginRuntimeTokenMetrics,
  clearRuntimeTokenMetrics,
  recordRuntimeTokenOutput,
  recordRuntimeTokenOutputObserved,
  recordRuntimeTokenToolSettled,
  recordRuntimeTokenUsage,
  resumeRuntimeTokenMetrics,
  runtimeTokenMetricsCollectionEnabled,
  settleRuntimeTokenMetrics,
  startRuntimeTokenMetricsModelCall,
} from '@wegent/chat-core/runtime-token-metrics'
import type { RuntimeContextUsage } from '@wegent/chat-core/runtime'

const MAX_RETAINED_TOKEN_METRICS_TASKS = 64

interface SharedTokenMetricTask {
  address: RuntimeTaskAddress
  refCount: number
  turnId: string | null
  baselineUsage: RuntimeContextUsage | null
}

/**
 * Retained workspace tabs share one parsed task stream, and the coordinator
 * hands callbacks to whichever tab is active. Metric turn ownership therefore
 * has to be task-scoped, not tab-scoped, or switching tabs mid-turn discards
 * the remaining deltas and settlement for the task.
 */
const sharedTokenMetricTasks = new Map<string, SharedTokenMetricTask>()

function acquireSharedTokenMetricTask(
  address: RuntimeTaskAddress,
  held: Set<string>
): SharedTokenMetricTask {
  const key = runtimeConversationKey(address)
  const existing = sharedTokenMetricTasks.get(key)
  const task = existing ?? {
    address,
    refCount: 0,
    turnId: null,
    baselineUsage: null,
  }
  task.address = address
  if (!held.has(key)) {
    task.refCount += 1
    held.add(key)
  }
  // Re-insert so the oldest entry is always the least recently used task.
  sharedTokenMetricTasks.delete(key)
  sharedTokenMetricTasks.set(key, task)
  return task
}

function releaseSharedTokenMetricTask(key: string, held: Set<string>): void {
  if (!held.delete(key)) return
  const task = sharedTokenMetricTasks.get(key)
  if (!task) return
  task.refCount -= 1
  if (task.refCount > 0) return
  sharedTokenMetricTasks.delete(key)
  clearRuntimeTokenMetrics(task.address)
}

export interface WorkbenchStreamInput {
  services: WorkbenchServices
  t: TFunction<'common'>
  updateLocalRuntimeTaskTitle: ReturnType<
    typeof useWorkbenchDataRefresh
  >['updateLocalRuntimeTaskTitle']
  updateLocalRuntimeTaskSupervisor: ReturnType<
    typeof useWorkbenchDataRefresh
  >['updateLocalRuntimeTaskSupervisor']
}
export interface WorkbenchStreamOwner {
  state: WorkbenchSessionState
  operations: WorkbenchSessionOperations
  telemetry: AiGenerationTelemetry
  inputs(): WorkbenchStreamInput
  isHeld(): boolean
  canNavigate(): boolean
  canSyncLifecycle(): boolean
}

/** Own native parser registrations and listeners for the lifetime of an actual Workbench tab. */
export function createWorkbenchSessionStreams(owner: WorkbenchStreamOwner, tabId?: string) {
  let services: WorkbenchServices | null = null
  let registration: RuntimeConversationStreamRegistration | null = null
  let unsubscribeWork: (() => void) | null = null
  let releaseConnections: (() => void) | null = null
  let unarchivedTasks: RuntimeTaskAddress[] = []
  const refreshQueue = createRuntimeWorkRefreshQueue(() => {
    const restored = unarchivedTasks
    unarchivedTasks = []
    return owner.operations.stableRefreshWorkLists({
      refreshDevices: false,
      ...(restored.length ? { unarchivedTasks: restored } : {}),
    })
  })
  const refreshChangedWork = () => {
    if (!owner.isHeld()) return Promise.resolve()
    return refreshQueue.refresh()
  }
  const retainedMetricKeys = new Set<string>()
  const rememberTokenMetricsTask = (address: RuntimeTaskAddress) => {
    const task = acquireSharedTokenMetricTask(address, retainedMetricKeys)
    while (retainedMetricKeys.size > MAX_RETAINED_TOKEN_METRICS_TASKS) {
      const oldest = retainedMetricKeys.values().next().value
      if (oldest === undefined) break
      releaseSharedTokenMetricTask(oldest, retainedMetricKeys)
    }
    return task
  }
  const activeTokenMetricsTurn = (address: RuntimeTaskAddress) => {
    const task = sharedTokenMetricTasks.get(runtimeConversationKey(address))
    return task?.turnId ?? null
  }
  /**
   * A tab that takes over an already started stream never sees the opening
   * start callback, so it has to take a reference on first contact. Otherwise
   * closing the previous tab would clear metrics for a turn that is still
   * streaming here.
   */
  const adoptTokenMetricsTask = (
    address: RuntimeTaskAddress
  ): SharedTokenMetricTask | undefined => {
    if (!runtimeTokenMetricsCollectionEnabled()) return undefined
    const key = runtimeConversationKey(address)
    const task = sharedTokenMetricTasks.get(key)
    if (!task) return undefined
    // Steady-state deltas hit this on every callback, so skip the bookkeeping
    // once this tab already holds a reference.
    if (!retainedMetricKeys.has(key)) acquireSharedTokenMetricTask(address, retainedMetricKeys)
    // The turn may have started while collection was disabled, in which case
    // the collector has no turn yet and would drop this callback.
    if (task.turnId) resumeRuntimeTokenMetrics({ address, turnId: task.turnId }, task.baselineUsage)
    return task
  }
  const handlers: RuntimeConversationStreamHandlers = {
    onMessageAction: (...args) => {
      if (owner.isHeld()) owner.operations.applyCanonicalRuntimeAction(...args)
    },
    onGuidanceApplied: (...args) => {
      if (owner.isHeld()) owner.operations.settleCanonicalRuntimeGuidance(...args)
    },
    onAssistantStart: (address, turnId) => {
      if (!owner.isHeld()) return
      // The lifecycle identity is tracked even while collection is off. The
      // producer suppresses repeat starts for a turn, so a preference enabled
      // mid-turn could otherwise never find the active turn id.
      const task = rememberTokenMetricsTask(address)
      const previousTurnId = task.turnId
      task.turnId = turnId
      if (previousTurnId === turnId) return
      if (!runtimeTokenMetricsCollectionEnabled()) {
        settleRuntimeConversationAcceptedMessage(address)
        owner.telemetry.onAssistantStart(address, turnId)
        return
      }
      settleRuntimeConversationAcceptedMessage(address)
      const baselineUsage = task.baselineUsage
      task.baselineUsage = null
      beginRuntimeTokenMetrics({ address, turnId }, baselineUsage)
      owner.telemetry.onAssistantStart(address, turnId)
    },
    onAssistantFirstToken: (address, turnId) => {
      if (owner.isHeld()) owner.telemetry.onAssistantFirstToken(address, turnId)
    },
    onAssistantOutputDelta: (address, turnId, output) => {
      if (!owner.isHeld()) return
      adoptTokenMetricsTask(address)
      if (activeTokenMetricsTurn(address) === turnId)
        recordRuntimeTokenOutput({ address, turnId }, output)
    },
    onAssistantOutputObserved: (address, turnId) => {
      if (!owner.isHeld()) return
      adoptTokenMetricsTask(address)
      if (activeTokenMetricsTurn(address) === turnId)
        recordRuntimeTokenOutputObserved({ address, turnId })
    },
    onAssistantGenerationStarted: (address, turnId) => {
      if (!owner.isHeld()) return
      adoptTokenMetricsTask(address)
      if (activeTokenMetricsTurn(address) === turnId)
        startRuntimeTokenMetricsModelCall({ address, turnId })
    },
    onAssistantToolSettled: (address, turnId) => {
      if (!owner.isHeld()) return
      adoptTokenMetricsTask(address)
      if (activeTokenMetricsTurn(address) === turnId)
        recordRuntimeTokenToolSettled({ address, turnId })
    },
    onAssistantResponseSize: (address, turnId, bytes) => {
      if (owner.isHeld()) owner.telemetry.onAssistantResponseSize(address, turnId, bytes)
    },
    onAssistantSettled: (address, turnId, outcome, errorType) => {
      if (!owner.isHeld()) return
      const task = sharedTokenMetricTasks.get(runtimeConversationKey(address))
      if (task?.turnId === turnId) {
        task.turnId = null
        settleRuntimeTokenMetrics({ address, turnId })
      }
      settleRuntimeConversationSubagents(address)
      owner.telemetry.onAssistantSettled(
        address,
        turnId,
        outcome === 'succeeded' ? 'success' : outcome === 'failed' ? 'failure' : 'cancelled',
        undefined,
        errorType
      )
      if (
        findRuntimeProvider(address.runtime)?.conversationPolicy.shouldRefreshTranscriptAfterTurn(
          turnId,
          outcome
        )
      ) {
        void owner.operations
          .stableLoadRuntimeTranscriptForPane(address, {
            refresh: true,
            refreshAfterTurnId: turnId,
          })
          .catch(error => console.warn('[Wework] Could not refresh edited conversation', error))
      }
      void owner.operations.syncRuntimeTaskUntilExecutorSettles(address, turnId)
      owner.operations.syncRuntimeGoalSnapshot(address)
    },
    onContextUsageUpdated: (...args) => {
      if (!owner.isHeld()) return
      const [address, usage] = args
      // Usage that belongs to a turn reaches the metrics through the
      // identity-checked onAssistantUsageUpdated callback. Recording it here as
      // well would let a delayed notification from an older turn relabel itself
      // with the active turn, so this path only keeps the baseline for the next
      // model call while no turn is active.
      if (runtimeTokenMetricsCollectionEnabled()) {
        const task = adoptTokenMetricsTask(address)
        if (task && !activeTokenMetricsTurn(address)) task.baselineUsage = usage
      }
      owner.operations.updateCanonicalRuntimeContextUsage(address, usage)
    },
    onAssistantUsageUpdated: (address, turnId, usage) => {
      if (!owner.isHeld()) return
      adoptTokenMetricsTask(address)
      if (activeTokenMetricsTurn(address) === turnId)
        recordRuntimeTokenUsage({ address, turnId }, usage)
    },
    onSubagentActivity: (...args) => {
      if (owner.isHeld()) applyRuntimeConversationSubagentActivity(...args)
    },
    onRuntimeTaskTitleUpdated: (address, payload) => {
      if (!owner.isHeld()) return
      owner.inputs().updateLocalRuntimeTaskTitle(address, payload.title)
      owner.state.dispatch({ type: 'runtime_task_title_updated', address, title: payload.title })
    },
    onRuntimeGoalUpdated: (address, payload) => {
      if (!owner.isHeld()) return
      syncRuntimeGoal(owner.state.lifecycleStore, address, payload.goal ?? null)
      owner.operations.syncRuntimeTaskSnapshot(address)
    },
    onRuntimeGoalCleared: address => {
      if (!owner.isHeld()) return
      syncRuntimeGoal(owner.state.lifecycleStore, address, null)
      owner.operations.syncRuntimeTaskSnapshot(address)
    },
    onRuntimeSupervisorUpdated: (address, payload) => {
      if (owner.isHeld())
        owner.inputs().updateLocalRuntimeTaskSupervisor(address, payload.supervisor)
    },
    onRuntimePlanUpdated: (...args) => {
      if (owner.isHeld()) setRuntimeConversationTaskPlan(...args)
    },
    onAssistantRecovered: address => {
      const task = sharedTokenMetricTasks.get(runtimeConversationKey(address))
      if (task) {
        task.turnId = null
        task.baselineUsage = null
      }
      clearRuntimeTokenMetrics(address)
    },
  }
  let workspaceListener: ReturnType<typeof installLocalWorkspaceOpenListener> = null
  const releaseWorkspaceListener = () => {
    const previous = workspaceListener
    workspaceListener = null
    void previous
      ?.then(unlisten => disposeDesktopListener(unlisten, 'local workspace open'))
      .catch(error =>
        console.debug('[Wework] Local workspace listener was unavailable during cleanup', error)
      )
  }
  const workListener = installMainRuntimeWorkChangedListener(refreshChangedWork, tabId)
  function update() {
    if (!owner.canNavigate()) releaseWorkspaceListener()
    else if (!workspaceListener)
      workspaceListener = installLocalWorkspaceOpenListener(
        async (...args) => {
          if (owner.isHeld()) await owner.operations.stableOpenStandaloneWorkspace(...args)
        },
        error => {
          if (owner.isHeld()) owner.operations.stableSetWorkbenchError(error)
        }
      )
    const next = owner.inputs().services
    if (
      services?.socketClient !== next.socketClient ||
      services?.projectChatClient !== next.projectChatClient
    ) {
      const release = releaseConnections
      releaseConnections = retainWorkbenchServiceConnections(next)
      release?.()
    }
    if (services?.chatStream !== next.chatStream) {
      unsubscribeWork?.()
      unsubscribeWork = next.chatStream.subscribe({
        onRuntimeWorkChanged: payload => {
          if (!owner.isHeld()) return
          if (payload.archiveCleanup) {
            const { workspacePath, errors } = payload.archiveCleanup
            const key = `${payload.deviceId ?? ''}\0${workspacePath}\0${payload.taskId}`
            if (errors.length) {
              reportArchivedCleanupFailure(
                key,
                owner
                  .inputs()
                  .t('workbench.archived_cleanup_partial_failed', { message: errors.join('; ') })
              )
            } else {
              clearArchivedCleanupFailures([key])
            }
          }
          if (payload.archived === false && payload.deviceId) {
            const restored = { deviceId: payload.deviceId, taskId: payload.taskId }
            unmarkRuntimeConversationArchived(restored)
            unarchivedTasks = mergeRuntimeTaskAddresses(unarchivedTasks, [restored])
          }
          if (payload.bindingChanged && payload.deviceId) {
            publishProjectSpaceTaskBindingChanged({
              task: { deviceId: payload.deviceId, taskId: payload.taskId },
              project: {
                projectStore: payload.bindingChanged.projectStore,
                projectId: payload.bindingChanged.projectId,
              },
              type: payload.bindingChanged.type,
              ...(payload.bindingChanged.itemId
                ? { itemId: payload.bindingChanged.itemId }
                : {}),
            })
          }
          void refreshChangedWork().catch(error =>
            console.warn('[Wework] Failed to refresh changed runtime work', error)
          )
        },
      })
    }
    services = next
    if (!registration)
      registration = registerRuntimeConversationStream(
        next.chatStream,
        handlers,
        owner.canSyncLifecycle()
      )
    else registration.update(next.chatStream, handlers, owner.canSyncLifecycle())
  }
  update()
  return {
    update,
    dispose() {
      registration?.()
      registration = null
      for (const key of [...retainedMetricKeys])
        releaseSharedTokenMetricTask(key, retainedMetricKeys)
      unsubscribeWork?.()
      unsubscribeWork = null
      refreshQueue.dispose()
      releaseWorkspaceListener()
      void workListener
        ?.then(unlisten => disposeDesktopListener(unlisten, 'runtime work changed'))
        .catch(error =>
          console.debug('[Wework] Runtime work listener was unavailable during cleanup', error)
        )
      releaseConnections?.()
      releaseConnections = null
    },
  }
}
