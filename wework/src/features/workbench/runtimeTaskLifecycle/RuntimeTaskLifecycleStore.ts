import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeGoalStatus,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import type { RuntimePaneTranscript } from '@/types/workbench'
import { ConversationFirstTurnTelemetry } from './conversationFirstTurnTelemetry'
import {
  runtimeConversationKey,
  supersededTurnIdsByConversation,
} from '../runtimeConversationCacheStore'
import { RuntimeMessageReceipts } from './RuntimeMessageReceipts'
import { readStoredTaskKeys, serializeTaskKeys } from './taskKeyStorage'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import { suppressesRuntimeTaskCompletionReminder } from '@/lib/runtime-task-visibility'
import { getUnambiguousWorkbenchDeviceAliases } from '@/lib/workbench-device'
import {
  emptyRuntimeTaskSummary,
  isRuntimeGoalExecutionActive,
  isRuntimeTaskAuthoritativeCompletion,
  isRuntimeTaskConfirmedActive,
  normalizeRuntimeTaskSummary,
  mergeRuntimeTaskSnapshotMetadata,
  shouldReplaceRuntimeTaskProjection,
  summarizeRuntimeTaskExecution,
} from './projection'
import { RuntimeTaskMachine, getRuntimeTaskLifecycleKey } from './RuntimeTaskMachine'
import {
  registerRuntimeLifecycleSubscriber,
  RuntimeLifecycleNotificationDiagnostics,
} from './runtimeLifecycleNotificationDiagnostics'
import type {
  RuntimeTaskLifecycleEvent,
  RuntimeTaskLifecycleSnapshot,
  RuntimeTaskLifecycleState,
  RuntimeTaskLifecycleStoreSnapshot,
} from './types'

type Listener = () => void
type TaskChangesListener = (
  keys: ReadonlySet<string>,
  before: RuntimeTaskLifecycleStoreSnapshot['tasks'],
  after: RuntimeTaskLifecycleStoreSnapshot['tasks']
) => void
interface TaskListener {
  address: RuntimeTaskAddress
  key: string
  notify: Listener
}

interface SyncTranscriptOptions {
  preserveActiveTurn?: boolean
}

interface TaskUnreadState {
  unread: boolean
  revision: number
}

const EMPTY_STORE_SNAPSHOT: RuntimeTaskLifecycleStoreSnapshot = {
  version: 0,
  tasks: new Map(),
  runningTaskKeys: new Set(),
  queuedTaskKeys: new Set(),
  unreadTaskKeys: new Set(),
}

export const RUNTIME_SETTLEMENT_TRANSCRIPT_PAGE_SIZE = 5

function sameTaskKeys(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const key of left) if (!right.has(key)) return false
  return true
}

function hasPendingContinuation(snapshot: RuntimeTaskLifecycleSnapshot): boolean {
  return snapshot.goalStatus === 'active' || snapshot.task?.supervisorCompletionPending === true
}

const RUNTIME_TASK_LIFECYCLE_READ_METHODS = new Set<PropertyKey>([
  'getSidebarSnapshot',
  'getActiveTurnAddresses',
  'subscribe',
  'subscribeTask',
  'subscribeTaskChanges',
  'getSnapshot',
  'getCurrentTask',
  'getTask',
  'getTaskRevision',
  'isPriorTurn',
  'selectTask',
])

export class RuntimeTaskLifecycleStore {
  readonly messageReceipts: RuntimeMessageReceipts
  readonly notificationScope: string
  private readonly firstTurnTelemetry = new ConversationFirstTurnTelemetry()
  private readonly machines = new Map<string, RuntimeTaskMachine>()
  private readonly deviceAliases = new Map<string, string>()
  private readonly unreadStateByTask: Map<string, TaskUnreadState>
  private readonly previousRunningTaskKeys: Set<string>
  private readonly deferredCompletionTaskKeys: Set<string>
  private readonly listeners = new Set<Listener>()
  private readonly taskListeners = new Map<string, Set<TaskListener>>()
  private readonly taskChangesListeners = new Set<TaskChangesListener>()
  private removedTaskKeys = new Set<string>()
  private aliasesChanged = false
  private readonly unreadStorageKey: string
  private readonly runningStorageKey: string
  private readonly deferredCompletionStorageKey: string
  private currentTaskKey: string | null = null
  private windowFocused = true
  private persistedUnreadSerialized: string | null = null
  private unreadPersistenceDirty = false
  private persistedRunningSerialized: string | null = null
  private persistedDeferredCompletionSerialized: string | null = null
  private unreadRevision = 0
  private version = 0
  private snapshot = EMPTY_STORE_SNAPSHOT
  private activeTurnAddresses: RuntimeTaskAddress[] = []
  private sidebarSnapshot = {
    runningTaskKeys: EMPTY_STORE_SNAPSHOT.runningTaskKeys,
    waitingTaskKeys: new Set<string>() as ReadonlySet<string>,
    busyTaskKeys: new Set<string>() as ReadonlySet<string>,
  }
  private batchDepth = 0
  private publishPending = false

  constructor(userId: number | string | null | undefined) {
    const storageScope = `wework.runtimeTaskLifecycle.${userId ?? 'anonymous'}`
    this.notificationScope = storageScope
    this.messageReceipts = new RuntimeMessageReceipts(`${storageScope}.messages.v1`)
    this.unreadStorageKey = `${storageScope}.unread.v2`
    this.runningStorageKey = `${storageScope}.running.v2`
    this.deferredCompletionStorageKey = `${storageScope}.deferredCompletion.v1`
    // Task snapshots may arrive separately, after device aliases and other events.
    const unreadKeys = readStoredTaskKeys(this.unreadStorageKey)
    this.unreadStateByTask = new Map(
      [...unreadKeys].map(key => [key, { unread: true, revision: 0 }])
    )
    this.persistedUnreadSerialized = serializeTaskKeys(unreadKeys)
    this.previousRunningTaskKeys = readStoredTaskKeys(this.runningStorageKey)
    this.persistedRunningSerialized = serializeTaskKeys(this.previousRunningTaskKeys)
    this.deferredCompletionTaskKeys = readStoredTaskKeys(this.deferredCompletionStorageKey)
    this.persistedDeferredCompletionSerialized = serializeTaskKeys(this.deferredCompletionTaskKeys)
  }

  subscribe = (listener: Listener): (() => void) => {
    registerRuntimeLifecycleSubscriber(listener)
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  subscribeTaskChanges = (listener: TaskChangesListener): (() => void) => {
    registerRuntimeLifecycleSubscriber(listener)
    this.taskChangesListeners.add(listener)
    return () => this.taskChangesListeners.delete(listener)
  }

  subscribeTask(address: RuntimeTaskAddress, notify: Listener): () => void {
    registerRuntimeLifecycleSubscriber(notify)
    const key = this.taskSubscriptionKey(address)
    const entry = { address, key, notify }
    this.addTaskListener(entry)
    return () => {
      const group = this.taskListeners.get(entry.key)
      group?.delete(entry)
      if (!group?.size) this.taskListeners.delete(entry.key)
    }
  }

  private taskSubscriptionKey(address: RuntimeTaskAddress): string {
    return getRuntimeTaskLifecycleKey(this.canonicalizeAddress(address))
  }

  private addTaskListener(entry: TaskListener): void {
    const group = this.taskListeners.get(entry.key) ?? new Set<TaskListener>()
    group.add(entry)
    this.taskListeners.set(entry.key, group)
  }

  getSnapshot = (): RuntimeTaskLifecycleStoreSnapshot => this.snapshot
  getSidebarSnapshot = () => this.sidebarSnapshot
  getActiveTurnAddresses = (): readonly RuntimeTaskAddress[] => this.activeTurnAddresses

  batch<T>(update: () => T): T {
    this.batchDepth++
    try {
      return update()
    } finally {
      this.batchDepth--
      if (this.batchDepth === 0 && this.publishPending) this.publish()
    }
  }

  isNewlyUnread(key: string): boolean {
    const state = this.unreadStateByTask.get(key)
    return state?.unread === true && state.revision > 0
  }

  getCurrentTask(): RuntimeTaskLifecycleSnapshot | null {
    if (!this.currentTaskKey) return null
    return this.snapshot.tasks.get(this.currentTaskKey) ?? null
  }

  getTask(address: RuntimeTaskAddress | null | undefined): RuntimeTaskLifecycleSnapshot | null {
    if (!address) return null
    const canonicalAddress = this.canonicalizeAddress(address)
    return this.machines.get(getRuntimeTaskLifecycleKey(canonicalAddress))?.getSnapshot() ?? null
  }

  getTaskRevision(address: RuntimeTaskAddress | null | undefined): number {
    if (!address) return 0
    const canonicalAddress = this.canonicalizeAddress(address)
    return this.machines.get(getRuntimeTaskLifecycleKey(canonicalAddress))?.getRevision() ?? 0
  }

  isPriorTurn(address: RuntimeTaskAddress, turnId: string): boolean {
    const canonicalAddress = this.canonicalizeAddress(address)
    return (
      this.machines.get(getRuntimeTaskLifecycleKey(canonicalAddress))?.isPriorTurn(turnId) ?? false
    )
  }

  selectTask(
    snapshot: RuntimeTaskLifecycleStoreSnapshot,
    address: RuntimeTaskAddress | null | undefined
  ): RuntimeTaskLifecycleSnapshot | null {
    if (!address) return null
    const canonicalAddress = this.canonicalizeAddress(address)
    return snapshot.tasks.get(getRuntimeTaskLifecycleKey(canonicalAddress)) ?? null
  }

  syncRuntimeWork(
    runtimeWork: RuntimeWorkListResponse | null | undefined,
    updatedAddress?: RuntimeTaskAddress
  ): void {
    if (!runtimeWork) return

    // A point update patches tasks in existing workspaces and leaves their aliases intact.
    let changed = !updatedAddress && this.registerRuntimeWorkAliases(runtimeWork)
    for (const workspace of collectRuntimeWorkspaces(runtimeWork)) {
      if (
        updatedAddress &&
        workspace.deviceId !== updatedAddress.deviceId &&
        workspace.remoteHostId !== updatedAddress.deviceId
      )
        continue
      const tasks = updatedAddress
        ? workspace.tasks.filter(task => task.taskId === updatedAddress.taskId)
        : workspace.tasks
      for (const task of tasks) {
        const address = getRuntimeTaskAddress(workspace, task)
        changed =
          this.reduceMachine(address, {
            type: 'executor_snapshot_received',
            address,
            task: normalizeRuntimeTaskSummary(task),
          }) || changed
      }
    }
    if (changed) this.publish()
  }

  invalidateNativeExecutions(): RuntimeTaskAddress[] {
    let changed = false
    const addresses: RuntimeTaskAddress[] = []
    for (const machine of this.machines.values()) {
      if (machine.getState().task?.executionState) {
        addresses.push(machine.getState().address)
        changed = machine.dispatch({ type: 'executor_replaced' }) || changed
      }
    }
    if (changed) this.publish()
    return addresses
  }

  syncDevices(devices: DeviceInfo[]): void {
    let changed = false
    const aliases = getUnambiguousWorkbenchDeviceAliases(devices)
    for (const [alias, canonicalDeviceId] of aliases) {
      if (alias !== canonicalDeviceId) continue
      if (this.deviceAliases.delete(alias)) this.aliasesChanged = changed = true
    }
    for (const [alias, canonicalDeviceId] of aliases) {
      if (alias === canonicalDeviceId) continue
      changed = this.registerDeviceAlias(alias, canonicalDeviceId) || changed
    }
    if (changed) this.publish()
  }

  syncRuntimeTask(
    address: RuntimeTaskAddress,
    task: RuntimeTaskSummary,
    expectedSnapshot?: RuntimeTaskLifecycleSnapshot | null
  ): boolean {
    const currentSnapshot = this.getTask(address)
    if (
      expectedSnapshot !== undefined &&
      runtimeTaskLifecycleTransitionChanged(expectedSnapshot, currentSnapshot)
    ) {
      return false
    }
    const measure = import.meta.env.VITE_WEWORK_E2E === 'true'
    const startedAt = measure ? performance.now() : 0
    const normalizedTask = normalizeRuntimeTaskSummary(task)
    const normalizedAt = measure ? performance.now() : 0
    const changed = this.reduceMachine(address, {
      type: 'executor_snapshot_received',
      address,
      task: normalizedTask,
    })
    const reducedAt = measure ? performance.now() : 0
    if (changed) this.publish()
    if (measure) {
      const durationMs = performance.now() - startedAt
      if (durationMs >= 16) {
        logRuntimeTaskCreateStage('runtime-slow-lifecycle-sync', {
          startedAt,
          durationMs,
          normalizationMs: normalizedAt - startedAt,
          reductionMs: reducedAt - normalizedAt,
          publicationMs: durationMs - (reducedAt - startedAt),
          changed,
        })
      }
    }
    const executionRunning = this.getTask(address)?.execution.running
    return (
      typeof normalizedTask.running !== 'boolean' || normalizedTask.running === executionRunning
    )
  }

  syncRuntimeTranscriptSnapshot(
    address: RuntimeTaskAddress,
    transcript: {
      running?: boolean
      turns: Array<{
        id: string | null
        status?: string | null
        completedAt?: string | number | null
      }>
    }
  ): void {
    if (this.getTask(address)?.task?.executionState) return
    if (transcript.running === true) {
      const current = this.getTask(address)
      if (shouldIgnoreStaleRunningTranscript(current)) return
      this.executorStarted(address)
      return
    }
    if (transcript.running !== false) return

    const terminalTurn = transcript.turns.findLast(turn => isTerminalTurnStatus(turn.status))
    const completedAt = terminalTurn?.completedAt
    if (completedAt == null) return

    const currentLifecycle = this.getTask(address)
    if (
      currentLifecycle?.turn.active &&
      terminalTurn?.id &&
      this.isPriorTurn(address, terminalTurn.id)
    )
      return
    const currentTask = currentLifecycle?.task
    if (!currentTask) {
      this.executorSettled(address)
      return
    }
    if (
      currentTask.completedAt != null &&
      String(currentTask.completedAt) === String(completedAt)
    ) {
      const currentTurnId = this.getTask(address)?.turn.id
      if (currentTurnId && terminalTurn?.id === currentTurnId) {
        this.executorSettled(address)
        this.turnSettled(address, currentTurnId, terminalTurnOutcome(terminalTurn.status))
      }
      return
    }

    const outcome = terminalTurnOutcome(terminalTurn?.status)
    this.syncRuntimeTask(address, {
      ...currentTask,
      ...(terminalTurn?.id
        ? { runtimeHandle: { ...currentTask.runtimeHandle, lastTurnId: terminalTurn.id } }
        : {}),
      running: false,
      completedAt,
      interactionStatus: outcome === 'succeeded' ? currentLifecycle.interactionStatus : null,
      status:
        outcome === 'failed'
          ? 'failed'
          : outcome === 'cancelled'
            ? 'cancelled'
            : currentTask.status,
      turnStatus:
        outcome === 'failed' ? 'failed' : outcome === 'cancelled' ? 'interrupted' : 'completed',
    })
  }

  setCurrentTask(address: RuntimeTaskAddress | null | undefined): void {
    const canonicalAddress = address ? this.canonicalizeAddress(address) : null
    const nextKey = canonicalAddress ? getRuntimeTaskLifecycleKey(canonicalAddress) : null
    if (nextKey === this.currentTaskKey) return
    this.currentTaskKey = nextKey
    if (canonicalAddress) {
      this.dispatch(canonicalAddress, { type: 'marked_read' })
      return
    }
    this.publish()
  }

  setWindowFocused(focused: boolean): void {
    if (focused === this.windowFocused) return
    this.windowFocused = focused
    if (!focused || !this.currentTaskKey) return
    const currentMachine = this.machines.get(this.currentTaskKey)
    if (currentMachine) this.dispatch(currentMachine.getState().address, { type: 'marked_read' })
  }

  sendRequested(
    address: RuntimeTaskAddress,
    options: { workspaceCreationKind?: string } = {}
  ): void {
    this.dispatch(address, {
      type: 'send_requested',
      ...(options.workspaceCreationKind
        ? { workspaceCreationKind: options.workspaceCreationKind }
        : {}),
    })
  }

  sendAccepted(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'send_accepted' })
  }

  sendQueued(address: RuntimeTaskAddress, queuePosition?: number | null): void {
    this.dispatch(address, { type: 'send_queued', queuePosition })
  }

  sendRejected(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'send_rejected' })
  }

  pendingSendCancelled(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'pending_send_cancelled' })
  }

  sendBlockedByActiveTurn(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'send_blocked_by_active_turn' })
  }

  stopRequested(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'stop_requested' })
  }

  stopRejected(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'stop_rejected' })
  }

  executorStarted(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'executor_started' })
  }

  executorSettled(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'executor_settled' })
  }

  turnStarted(
    address: RuntimeTaskAddress,
    turnId?: string | null,
    clientUserMessageId?: string | null
  ): void {
    if (turnId && clientUserMessageId) {
      this.firstTurnTelemetry.identify(
        this.taskSubscriptionKey(address),
        turnId,
        clientUserMessageId
      )
    }
    this.dispatch(address, { type: 'turn_started', turnId })
  }

  beginFirstTurnTelemetry(address: RuntimeTaskAddress, messageId: string, launchId: string) {
    const finish = this.firstTurnTelemetry.begin(
      this.taskSubscriptionKey(address),
      messageId,
      launchId
    )
    return (resolved?: RuntimeTaskAddress) => finish(resolved && this.taskSubscriptionKey(resolved))
  }

  settleFirstTurn(
    address: RuntimeTaskAddress,
    turnId: string,
    outcome: 'succeeded' | 'failed' | 'cancelled'
  ): void {
    this.firstTurnTelemetry.settle(this.taskSubscriptionKey(address), turnId, outcome)
  }

  turnSettled(
    address: RuntimeTaskAddress,
    turnId?: string | null,
    outcome?: 'succeeded' | 'failed' | 'cancelled'
  ): void {
    this.dispatch(address, { type: 'turn_settled', turnId, outcome })
  }

  userInputRequested(address: RuntimeTaskAddress, delivery?: 'async'): void {
    this.dispatch(address, { type: 'user_input_requested', delivery })
  }

  userInputResponded(address: RuntimeTaskAddress): void {
    this.dispatch(address, { type: 'user_input_responded' })
  }

  syncTranscript(
    address: RuntimeTaskAddress,
    transcript: RuntimePaneTranscript,
    options: SyncTranscriptOptions = {}
  ): void {
    const firstTurnKey = this.taskSubscriptionKey(address)
    const messageId = this.firstTurnTelemetry.messageId(firstTurnKey)
    if (messageId) {
      // Recovery reads one five-turn page. Full history has the initial turn at
      // its chronological start, so a longer snapshot needs the same bound.
      const turn = transcript.turns
        .slice(0, RUNTIME_SETTLEMENT_TRANSCRIPT_PAGE_SIZE)
        .find(turn => turn.clientUserMessageId === messageId)
      if (turn?.id && isTerminalTurnStatus(turn.status)) {
        this.firstTurnTelemetry.settle(firstTurnKey, turn.id, terminalTurnOutcome(turn.status), {
          supersededTurnIds: supersededTurnIdsByConversation.get(runtimeConversationKey(address)),
        })
      }
    }
    const before = this.getTask(address)
    if (before?.task?.executionState) return
    // Only the latest canonical turn can identify the current execution.
    const latestTurn = transcript.turns.at(-1)
    const streamingTurn =
      latestTurn?.status === 'pending' || latestTurn?.status === 'streaming'
        ? latestTurn
        : undefined
    if (before?.sendCancelled && (transcript.running === true || streamingTurn)) return
    logRuntimeTaskCreateStage('lifecycle-transcript-received', {
      taskId: address.taskId,
      deviceId: address.deviceId,
      running: transcript.running ?? null,
      preserveActiveTurn: options.preserveActiveTurn === true,
    })
    const recoveredTurn = before?.turn
    const completedRecoveredTurn =
      transcript.running === false && recoveredTurn?.phase === 'streaming'
        ? transcript.turns.find(
            turn => turn.id === recoveredTurn.id && isTerminalTurnStatus(turn.status)
          )
        : undefined
    if (completedRecoveredTurn) {
      // Canonical history can settle a recovered turn even when a newer turn was observed first.
      this.executorSettled(address)
    }
    const currentTurn = this.getTask(address)?.turn
    const terminalTurn = transcript.turns.findLast(turn => isTerminalTurnStatus(turn.status))
    const ignoreStaleIdleTranscript =
      transcript.running === false &&
      ((currentTurn?.phase === 'submitting' && currentTurn.id === null) ||
        (currentTurn?.phase === 'awaiting' && currentTurn.id === null && !terminalTurn?.id) ||
        (options.preserveActiveTurn === true &&
          (this.getTask(address)?.derived.isRunning ?? false)) ||
        Boolean(
          currentTurn?.active && terminalTurn?.id && this.isPriorTurn(address, terminalTurn.id)
        ))
    if (!ignoreStaleIdleTranscript) this.syncRuntimeTranscriptSnapshot(address, transcript)
    const hasStreamingTurn = Boolean(streamingTurn)
    const current = this.getTask(address)
    const ignoreStaleRunningTranscript = shouldIgnoreStaleRunningTranscript(current)
    if (hasStreamingTurn) {
      if (ignoreStaleRunningTranscript) {
        const machine = this.ensureMachine(this.canonicalizeAddress(address))
        for (const turn of transcript.turns) {
          if (turn.id && (turn.status === 'pending' || turn.status === 'streaming')) {
            machine.observeTurn(turn.id)
          }
        }
        return
      }
      if (
        streamingTurn?.id &&
        ((currentTurn?.active && this.isPriorTurn(address, streamingTurn.id)) ||
          (transcript.running === false &&
            (currentTurn?.id ?? currentTurn?.latestId) &&
            streamingTurn.id !== (currentTurn?.id ?? currentTurn?.latestId)))
      )
        return
      this.executorStarted(address)
      this.dispatch(address, {
        type: 'turn_recovered',
        streaming: true,
        turnId: streamingTurn?.id,
      })
    } else if (transcript.running === true) {
      if (!ignoreStaleRunningTranscript) {
        this.executorStarted(address)
      }
      if (
        (current?.execution.phase === 'idle' || current?.execution.phase === 'running') &&
        !current.turn.active &&
        latestTurn?.id &&
        isTerminalTurnStatus(latestTurn.status) &&
        (current.turn.latestId === null || current.turn.latestId === latestTurn.id)
      ) {
        // Older streaming history may coexist with the latest terminal turn.
        // Retain terminal identity even when completed task metadata arrives after history.
        // Execution ownership and a known later turn remain independent of that history.
        this.turnSettled(address, latestTurn.id, terminalTurnOutcome(latestTurn.status))
      }
    } else if (transcript.running === false && !ignoreStaleIdleTranscript) {
      this.executorSettled(address)
      this.turnSettled(
        address,
        terminalTurn?.id,
        terminalTurn ? terminalTurnOutcome(terminalTurn.status) : undefined
      )
    }
  }

  goalStatusReceived(address: RuntimeTaskAddress, goalStatus: RuntimeGoalStatus | null): void {
    this.dispatch(address, { type: 'goal_status_received', goalStatus })
  }

  markRead(address: RuntimeTaskAddress): void {
    this.messageReceipts.markRead(getRuntimeTaskLifecycleKey(this.canonicalizeAddress(address)))
    this.dispatch(address, { type: 'marked_read' })
  }

  remove(address: RuntimeTaskAddress): void {
    const canonicalAddress = this.canonicalizeAddress(address)
    const key = getRuntimeTaskLifecycleKey(canonicalAddress)
    const removed = this.machines.delete(key)
    if (removed) this.removedTaskKeys.add(key)
    const changes = [
      removed,
      this.deleteUnreadState(key),
      this.previousRunningTaskKeys.delete(key),
      this.deferredCompletionTaskKeys.delete(key),
    ]
    if (changes.some(Boolean)) this.publish()
  }

  rename(previous: RuntimeTaskAddress, next: RuntimeTaskAddress): void {
    const canonicalPrevious = this.canonicalizeAddress(previous)
    const canonicalNext = this.canonicalizeAddress(next)
    const previousKey = getRuntimeTaskLifecycleKey(canonicalPrevious)
    const nextKey = getRuntimeTaskLifecycleKey(canonicalNext)
    if (previousKey === nextKey) return

    const previousMachine = this.machines.get(previousKey)
    if (previousMachine) {
      this.mergeMachineIntoAddress(previousKey, previousMachine, canonicalNext)
      this.publish()
    } else if (this.movePersistedTaskState(previousKey, nextKey)) {
      const nextMachine = this.machines.get(nextKey)
      if (nextMachine) this.restoreMachineUnread(nextKey, nextMachine)
      this.publish()
    }
  }

  private dispatch(address: RuntimeTaskAddress, event: RuntimeTaskLifecycleEvent): void {
    if (this.reduceMachine(address, event)) this.publish()
  }

  private reduceMachine(address: RuntimeTaskAddress, event: RuntimeTaskLifecycleEvent): boolean {
    const canonicalAddress = this.canonicalizeAddress(address)
    let canonicalEvent =
      event.type === 'executor_snapshot_received' ? { ...event, address: canonicalAddress } : event
    const machine = this.ensureMachine(canonicalAddress)
    const previous = machine.getSnapshot()
    const hasPendingSend =
      previous.turn.active &&
      previous.turn.id === null &&
      machine.getState().expectedExecutorRunning === true
    const confirmsAcceptedSend =
      hasPendingSend &&
      previous.turn.phase === 'awaiting' &&
      canonicalEvent.type === 'executor_snapshot_received' &&
      canonicalEvent.task.running === true
    // Native snapshots are ordered by revision and executor epoch. Legacy turn
    // history must not reject their authoritative startup or settlement updates.
    if (
      canonicalEvent.type === 'executor_snapshot_received' &&
      !canonicalEvent.task.executionState &&
      !confirmsAcceptedSend &&
      (previous.turn.active
        ? previous.task !== null
        : previous.turn.outcome !== null && !isRuntimeTaskConfirmedActive(canonicalEvent.task)) &&
      typeof canonicalEvent.task.runtimeHandle?.lastTurnId === 'string' &&
      machine.isPriorTurn(canonicalEvent.task.runtimeHandle.lastTurnId)
    ) {
      logRuntimeTaskCreateStage('lifecycle-snapshot-skipped', {
        taskId: canonicalAddress.taskId,
        deviceId: canonicalAddress.deviceId,
        reason: 'prior-turn',
        receivedTurnId: canonicalEvent.task.runtimeHandle.lastTurnId,
        activeTurnId: previous.turn.id,
        latestTurnId: previous.turn.latestId,
      })
      return false
    }
    if (
      canonicalEvent.type === 'executor_snapshot_received' &&
      !canonicalEvent.task.executionState &&
      canonicalEvent.task.running === true &&
      !confirmsAcceptedSend &&
      !isRuntimeGoalExecutionActive(canonicalEvent.task) &&
      typeof canonicalEvent.task.runtimeHandle?.lastTurnId === 'string' &&
      machine.isSettledTurn(canonicalEvent.task.runtimeHandle.lastTurnId)
    ) {
      logRuntimeTaskCreateStage('lifecycle-snapshot-skipped', {
        taskId: canonicalAddress.taskId,
        deviceId: canonicalAddress.deviceId,
        reason: 'settled-turn',
        receivedTurnId: canonicalEvent.task.runtimeHandle.lastTurnId,
        activeTurnId: previous.turn.id,
        latestTurnId: previous.turn.latestId,
      })
      return false
    }
    const key = previous.key
    const wasRunning = previous.derived.isRunning || this.previousRunningTaskKeys.has(key)
    if (
      canonicalEvent.type === 'executor_snapshot_received' &&
      previous.task &&
      !shouldReplaceRuntimeTaskProjection(previous.task, canonicalEvent.task, hasPendingSend)
    ) {
      const metadata = mergeRuntimeTaskSnapshotMetadata(previous.task, canonicalEvent.task)
      if (metadata === previous.task) return false
      canonicalEvent = { ...canonicalEvent, task: metadata }
    }
    const eventChanged = machine.dispatch(canonicalEvent)
    let changed = eventChanged
    const next = machine.getSnapshot()
    if (
      import.meta.env.VITE_WEWORK_RUNTIME_DEBUG === '1' &&
      (previous.execution.phase !== next.execution.phase ||
        previous.turn.phase !== next.turn.phase ||
        canonicalEvent.type === 'send_accepted')
    ) {
      logRuntimeTaskCreateStage('lifecycle-transition', {
        taskId: canonicalAddress.taskId,
        deviceId: canonicalAddress.deviceId,
        event: canonicalEvent.type,
        previousExecution: previous.execution.phase,
        execution: next.execution.phase,
        previousTurn: previous.turn.phase,
        turn: next.turn.phase,
        ...(canonicalEvent.type === 'executor_snapshot_received'
          ? {
              previousTask: summarizeRuntimeTaskExecution(previous.task),
              receivedTask: summarizeRuntimeTaskExecution(canonicalEvent.task),
            }
          : {}),
      })
    }
    if (
      canonicalEvent.type === 'turn_settled' &&
      previous.task?.running === true &&
      import.meta.env.VITE_WEWORK_RUNTIME_DEBUG === '1'
    ) {
      console.info('[Wework] Runtime turn settled before executor became idle', {
        deviceId: canonicalAddress.deviceId,
        taskId: canonicalAddress.taskId,
        turnId: canonicalEvent.turnId ?? previous.turn.id,
        previousExecutionPhase: previous.execution.phase,
        nextExecutionPhase: next.execution.phase,
        previousTurnPhase: previous.turn.phase,
        nextTurnPhase: next.turn.phase,
        executorSnapshotRunning: previous.task.running,
      })
    }
    if (next.derived.isRunning) this.previousRunningTaskKeys.add(key)
    else this.previousRunningTaskKeys.delete(key)
    if (suppressesRuntimeTaskCompletionReminder(next.task ?? next.address)) {
      return this.clearCompletionUnread(key, machine) || changed
    }
    // A task is read only while its pane is open and the window is focused.
    // Background completion of the open task still needs an unread reminder.
    const currentTaskVisible = next.key === this.currentTaskKey && this.windowFocused
    const backgroundIdle = !next.derived.isRunning && !next.derived.isQueued && !currentTaskVisible
    if (backgroundIdle && (wasRunning || this.deferredCompletionTaskKeys.has(key))) {
      if (hasPendingContinuation(next)) this.deferredCompletionTaskKeys.add(key)
      else {
        this.deferredCompletionTaskKeys.delete(key)
        changed = machine.dispatch({ type: 'marked_unread' }) || changed
      }
    }
    if (next.derived.isRunning || currentTaskVisible || canonicalEvent.type === 'marked_read') {
      changed = this.deferredCompletionTaskKeys.delete(key) || changed
      changed = machine.dispatch({ type: 'marked_read' }) || changed
    }
    if (canonicalEvent.type === 'marked_read' || currentTaskVisible) {
      this.recordUnreadState(key, false)
    } else if (next.derived.isRunning) {
      // An old running projection must not acknowledge a newer completion on another alias.
      this.deleteUnreadState(key)
    } else if (previous.unread !== machine.getState().unread) {
      this.recordUnreadState(key, machine.getState().unread)
    }
    return changed
  }

  private ensureMachine(canonicalAddress: RuntimeTaskAddress): RuntimeTaskMachine {
    const key = getRuntimeTaskLifecycleKey(canonicalAddress)
    const existing = this.machines.get(key)
    if (existing) return existing

    const machine = new RuntimeTaskMachine(
      canonicalAddress,
      this.unreadStateByTask.get(key)?.unread ?? false
    )
    this.machines.set(key, machine)
    return machine
  }

  private canonicalizeAddress(address: RuntimeTaskAddress): RuntimeTaskAddress {
    const deviceId = this.resolveDeviceId(address.deviceId)
    return deviceId === address.deviceId ? address : { ...address, deviceId }
  }

  private resolveDeviceId(deviceId: string): string {
    if (!this.deviceAliases.has(deviceId)) return deviceId
    let current = deviceId
    const visited = new Set<string>()
    while (!visited.has(current)) {
      visited.add(current)
      const next = this.deviceAliases.get(current)
      if (!next || next === current) break
      current = next
    }
    return current
  }

  private registerRuntimeWorkAliases(runtimeWork: RuntimeWorkListResponse): boolean {
    let changed = false
    for (const workspace of collectRuntimeWorkspaces(runtimeWork)) {
      const alias = workspace.remoteHostId?.trim()
      const canonicalDeviceId = workspace.deviceId.trim()
      if (!alias || !canonicalDeviceId || alias === canonicalDeviceId) continue
      changed = this.registerDeviceAlias(alias, canonicalDeviceId) || changed
    }
    return changed
  }

  private registerDeviceAlias(alias: string, canonicalDeviceId: string): boolean {
    const canonical = this.resolveDeviceId(canonicalDeviceId)
    if (this.resolveDeviceId(alias) === canonical) return false

    this.deviceAliases.set(alias, canonical)
    this.aliasesChanged = true
    const prefix = `${alias}\0`
    const storedKeys = new Set([
      ...this.unreadStateByTask.keys(),
      ...this.previousRunningTaskKeys,
      ...this.deferredCompletionTaskKeys,
    ])
    const migratedKeys = new Set<string>()
    for (const key of storedKeys) {
      if (!key.startsWith(prefix)) continue
      const nextKey = `${canonical}\0${key.slice(prefix.length)}`
      this.movePersistedTaskState(key, nextKey)
      migratedKeys.add(nextKey)
    }
    for (const [key, machine] of [...this.machines]) {
      const address = machine.getState().address
      if (address.deviceId !== alias) continue
      const nextAddress = { ...address, deviceId: canonical }
      this.mergeMachineIntoAddress(key, machine, nextAddress)
    }
    for (const key of migratedKeys) {
      const machine = this.machines.get(key)
      if (machine) this.restoreMachineUnread(key, machine)
    }
    return true
  }

  private mergeMachineIntoAddress(
    previousKey: string,
    previousMachine: RuntimeTaskMachine,
    nextAddress: RuntimeTaskAddress
  ): void {
    const previousState = previousMachine.getState()
    const nextKey = getRuntimeTaskLifecycleKey(nextAddress)
    this.firstTurnTelemetry.rename(previousKey, nextKey)
    this.movePersistedTaskState(previousKey, nextKey)
    const nextMachine = this.ensureMachine(nextAddress)
    nextMachine.mergeTurnHistory(previousMachine)
    const nextTask = nextMachine.getState().task
    const previousTask = previousState.task
    const preferPreviousTask = Boolean(
      !nextTask || (previousTask && shouldReplaceRuntimeTaskProjection(nextTask, previousTask))
    )
    if (preferPreviousTask) {
      nextMachine.dispatch({
        type: 'executor_snapshot_received',
        address: nextAddress,
        task: previousTask ?? emptyRuntimeTaskSummary(nextAddress),
      })
    }
    if (preferPreviousTask || !previousTask) {
      this.mergeMachineState(previousState, nextMachine)
    }
    this.restoreMachineUnread(nextKey, nextMachine)
    if (!nextMachine.getSnapshot().derived.isRunning) this.previousRunningTaskKeys.delete(nextKey)
    this.machines.delete(previousKey)
    this.removedTaskKeys.add(previousKey)
    if (this.currentTaskKey === previousKey) this.currentTaskKey = nextKey
  }

  private movePersistedTaskState(previousKey: string, nextKey: string): boolean {
    this.messageReceipts.merge(previousKey, nextKey)
    const previousUnread = this.unreadStateByTask.get(previousKey)
    const nextUnread = this.unreadStateByTask.get(nextKey)
    let changed = this.deleteUnreadState(previousKey)
    if (previousUnread && (!nextUnread || previousUnread.revision > nextUnread.revision)) {
      this.setUnreadState(nextKey, previousUnread)
    }
    for (const keys of [this.previousRunningTaskKeys, this.deferredCompletionTaskKeys]) {
      if (!keys.delete(previousKey)) continue
      keys.add(nextKey)
      changed = true
    }
    return changed
  }

  private restoreMachineUnread(key: string, machine: RuntimeTaskMachine): void {
    const snapshot = machine.getSnapshot()
    if (suppressesRuntimeTaskCompletionReminder(snapshot.task ?? snapshot.address)) {
      this.clearCompletionUnread(key, machine)
      return
    }
    const currentTaskVisible = key === this.currentTaskKey && this.windowFocused
    if (snapshot.execution.known && !snapshot.derived.isRunning) {
      const wasRunning = this.previousRunningTaskKeys.delete(key)
      if (
        (wasRunning || this.deferredCompletionTaskKeys.has(key)) &&
        !snapshot.derived.isQueued &&
        !currentTaskVisible &&
        !this.unreadStateByTask.has(key)
      ) {
        if (hasPendingContinuation(snapshot)) this.deferredCompletionTaskKeys.add(key)
        else {
          this.deferredCompletionTaskKeys.delete(key)
          this.recordUnreadState(key, true)
        }
      }
    }
    if (snapshot.derived.isRunning || currentTaskVisible) {
      machine.dispatch({ type: 'marked_read' })
      if (currentTaskVisible) this.recordUnreadState(key, false)
      else this.deleteUnreadState(key)
      this.deferredCompletionTaskKeys.delete(key)
    } else {
      const unread = this.unreadStateByTask.get(key)
      if (unread) machine.dispatch({ type: unread.unread ? 'marked_unread' : 'marked_read' })
    }
  }

  private clearCompletionUnread(key: string, machine: RuntimeTaskMachine): boolean {
    const deferred = this.deferredCompletionTaskKeys.delete(key)
    if (this.unreadStateByTask.get(key)?.unread) this.recordUnreadState(key, false)
    return machine.dispatch({ type: 'marked_read' }) || deferred
  }

  private recordUnreadState(key: string, unread: boolean): void {
    this.setUnreadState(key, { unread, revision: ++this.unreadRevision })
  }

  private setUnreadState(key: string, state: TaskUnreadState): void {
    if (state.unread !== (this.unreadStateByTask.get(key)?.unread ?? false)) {
      this.unreadPersistenceDirty = true
    }
    this.unreadStateByTask.set(key, state)
  }

  private deleteUnreadState(key: string): boolean {
    if (this.unreadStateByTask.get(key)?.unread) this.unreadPersistenceDirty = true
    return this.unreadStateByTask.delete(key)
  }

  private mergeMachineState(
    previousState: RuntimeTaskLifecycleState,
    nextMachine: RuntimeTaskMachine
  ): void {
    if (previousState.hasAuthoritativeGoalStatus) {
      nextMachine.dispatch({
        type: 'goal_status_received',
        goalStatus: previousState.goalStatus,
      })
    }
    const sendRequestedEvent: RuntimeTaskLifecycleEvent = {
      type: 'send_requested',
      ...(previousState.workspaceCreationKind
        ? { workspaceCreationKind: previousState.workspaceCreationKind }
        : {}),
    }
    if (previousState.executionPhase === 'starting') {
      nextMachine.dispatch(sendRequestedEvent)
    } else if (previousState.executionPhase === 'running') {
      nextMachine.dispatch({ type: 'executor_started' })
    }
    if (previousState.turnPhase === 'streaming') {
      nextMachine.dispatch({ type: 'turn_started', turnId: previousState.activeTurnId })
    } else if (previousState.turnPhase === 'submitting') {
      nextMachine.dispatch(sendRequestedEvent)
    } else if (previousState.turnPhase === 'awaiting') {
      nextMachine.dispatch({ type: 'send_accepted' })
    }
    if (
      previousState.turnOutcome ||
      (previousState.turnPhase === 'idle' && previousState.latestTurnId)
    ) {
      nextMachine.dispatch({
        type: 'turn_settled',
        outcome: previousState.turnOutcome ?? undefined,
        turnId: previousState.latestTurnId,
      })
    }
  }

  private publish(): void {
    if (this.batchDepth > 0) {
      this.publishPending = true
      return
    }
    this.publishPending = false
    const measure = import.meta.env.VITE_WEWORK_E2E === 'true'
    const startedAt = measure ? performance.now() : 0
    const previousTasks = this.snapshot.tasks
    const trackTaskChanges = this.taskChangesListeners.size > 0
    const changedKeys = this.removedTaskKeys
    this.removedTaskKeys = new Set()
    const tasks = new Map<string, RuntimeTaskLifecycleSnapshot>()
    const activeTurnAddresses: RuntimeTaskAddress[] = []
    const runningTaskKeys = new Set<string>()
    const queuedTaskKeys = new Set<string>()
    const unreadTaskKeys = new Set<string>()
    const waitingTaskKeys = new Set<string>()
    const busyTaskKeys = new Set<string>()
    for (const [key, machine] of this.machines) {
      const task = machine.getSnapshot()
      const previousTask = previousTasks.get(key)
      tasks.set(key, task)
      if (task.turn.active) activeTurnAddresses.push(task.address)
      if (previousTask !== task) {
        if (trackTaskChanges || this.taskListeners.has(key)) changedKeys.add(key)
        // Unknown machines keep their persisted unread state until their first projection.
        if (
          !this.unreadPersistenceDirty &&
          (previousTask?.derived.shouldShowUnread ?? true) !== task.derived.shouldShowUnread &&
          this.unreadStateByTask.get(key)?.unread
        ) {
          this.unreadPersistenceDirty = true
        }
      }
      if (task.derived.isRunning) runningTaskKeys.add(key)
      if (task.derived.isQueued) queuedTaskKeys.add(key)
      if (task.derived.shouldShowUnread) unreadTaskKeys.add(key)
      if (task.derived.shouldShowSidebarWaiting) waitingTaskKeys.add(key)
      if (task.derived.isBusy) busyTaskKeys.add(key)
    }
    this.version += 1
    this.activeTurnAddresses = activeTurnAddresses
    this.snapshot = {
      version: this.version,
      tasks,
      runningTaskKeys,
      queuedTaskKeys,
      unreadTaskKeys,
    }
    const sidebar = this.sidebarSnapshot
    const sameRunning = sameTaskKeys(sidebar.runningTaskKeys, runningTaskKeys)
    const sameWaiting = sameTaskKeys(sidebar.waitingTaskKeys, waitingTaskKeys)
    const sameBusy = sameTaskKeys(sidebar.busyTaskKeys, busyTaskKeys)
    if (!sameRunning || !sameWaiting || !sameBusy) {
      this.sidebarSnapshot = {
        runningTaskKeys: sameRunning ? sidebar.runningTaskKeys : runningTaskKeys,
        waitingTaskKeys: sameWaiting ? sidebar.waitingTaskKeys : waitingTaskKeys,
        busyTaskKeys: sameBusy ? sidebar.busyTaskKeys : busyTaskKeys,
      }
    }
    const projectedAt = measure ? performance.now() : 0
    this.persistUnreadKeys()
    this.persistRunningKeys()
    this.persistDeferredCompletionKeys()
    const persistedAt = measure ? performance.now() : 0
    const diagnostics = measure ? new RuntimeLifecycleNotificationDiagnostics(startedAt) : null
    const reindexStartedAt = measure ? performance.now() : 0
    const migratedListeners = this.reindexTaskListeners()
    const reindexedAt = measure ? performance.now() : 0
    this.listeners.forEach(listener =>
      diagnostics ? diagnostics.notify('global', listener, undefined) : listener()
    )
    if (changedKeys.size)
      this.taskChangesListeners.forEach(listener =>
        diagnostics
          ? diagnostics.notify(
              'taskChanges',
              listener,
              undefined,
              changedKeys,
              previousTasks,
              tasks
            )
          : listener(changedKeys, previousTasks, tasks)
      )
    for (const key of changedKeys) {
      this.taskListeners
        .get(key)
        ?.forEach(entry =>
          diagnostics ? diagnostics.notify('keyed', entry.notify, entry) : entry.notify()
        )
    }
    for (const entry of migratedListeners) {
      if (!changedKeys.has(entry.key) && this.taskListeners.get(entry.key)?.has(entry)) {
        if (diagnostics) diagnostics.notify('migrated', entry.notify, entry)
        else entry.notify()
      }
    }
    if (measure) {
      const durationMs = performance.now() - startedAt
      if (durationMs >= 16) {
        diagnostics?.log(
          {
            startedAt,
            durationMs,
            projectionMs: projectedAt - startedAt,
            persistenceMs: persistedAt - projectedAt,
            notificationMs: durationMs - (persistedAt - startedAt),
            taskCount: tasks.size,
            changedTaskCount: changedKeys.size,
          },
          reindexedAt - reindexStartedAt
        )
      }
    }
  }

  private reindexTaskListeners(): TaskListener[] {
    if (!this.aliasesChanged) return []
    this.aliasesChanged = false
    const entries = [...this.taskListeners.values()].flatMap(group => [...group])
    const migrated: TaskListener[] = []
    this.taskListeners.clear()
    for (const entry of entries) {
      const key = this.taskSubscriptionKey(entry.address)
      if (key !== entry.key) migrated.push(entry)
      entry.key = key
      this.addTaskListener(entry)
    }
    return migrated
  }

  private persistUnreadKeys(): void {
    if (!this.unreadPersistenceDirty || typeof window === 'undefined') return
    const { tasks, unreadTaskKeys } = this.snapshot
    const keys = new Set<string>()
    for (const [key, state] of this.unreadStateByTask) {
      if (state.unread && (!tasks.has(key) || unreadTaskKeys.has(key))) keys.add(key)
    }
    const serialized = serializeTaskKeys(keys)
    try {
      if (serialized !== this.persistedUnreadSerialized) {
        window.localStorage.setItem(this.unreadStorageKey, serialized)
      }
      this.persistedUnreadSerialized = serialized
      this.unreadPersistenceDirty = false
    } catch (error) {
      console.warn('Failed to persist runtime task unread state', error)
    }
  }

  private persistRunningKeys(): void {
    if (typeof window === 'undefined') return
    const serialized = serializeTaskKeys(this.previousRunningTaskKeys)
    if (serialized === this.persistedRunningSerialized) return
    try {
      window.localStorage.setItem(this.runningStorageKey, serialized)
      this.persistedRunningSerialized = serialized
    } catch (error) {
      console.warn('Failed to persist runtime task running state', error)
    }
  }

  private persistDeferredCompletionKeys(): void {
    if (typeof window === 'undefined') return
    const serialized = serializeTaskKeys(this.deferredCompletionTaskKeys)
    if (serialized === this.persistedDeferredCompletionSerialized) return
    try {
      window.localStorage.setItem(this.deferredCompletionStorageKey, serialized)
      this.persistedDeferredCompletionSerialized = serialized
    } catch (error) {
      console.warn('Failed to persist deferred runtime task completion', error)
    }
  }
}

export function createRuntimeTaskLifecycleOwnershipView(
  store: RuntimeTaskLifecycleStore,
  canWrite: () => boolean
): RuntimeTaskLifecycleStore {
  const methods = new Map<PropertyKey, (...args: unknown[]) => unknown>()
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      const existing = methods.get(property)
      if (existing) return existing
      const method = RUNTIME_TASK_LIFECYCLE_READ_METHODS.has(property)
        ? value.bind(target)
        : (...args: unknown[]) => {
            if (!canWrite()) {
              if (property === 'syncTranscript') {
                const address = args[0] as RuntimeTaskAddress
                logRuntimeTaskCreateStage('pane-transcript-write-skipped', {
                  taskId: address.taskId,
                  deviceId: address.deviceId,
                  reason: 'inactive-owner',
                })
              }
              return property === 'syncRuntimeTask' ? false : undefined
            }
            return value.apply(target, args)
          }
      methods.set(property, method)
      return method
    },
  })
}

export function runtimeTaskLifecycleTransitionChanged(
  expected: RuntimeTaskLifecycleSnapshot | null,
  current: RuntimeTaskLifecycleSnapshot | null
): boolean {
  if (!expected || !current) return expected !== current
  return (
    expected.execution.phase !== current.execution.phase ||
    expected.turn.phase !== current.turn.phase ||
    expected.turn.id !== current.turn.id ||
    expected.turn.latestId !== current.turn.latestId ||
    expected.turn.outcome !== current.turn.outcome ||
    expected.sendCancelled !== current.sendCancelled ||
    expected.goalStatus !== current.goalStatus ||
    expected.continuable !== current.continuable
  )
}

function shouldIgnoreStaleRunningTranscript(current: RuntimeTaskLifecycleSnapshot | null): boolean {
  return Boolean(
    current &&
    !current.derived.isRunning &&
    (current.task?.goalExecutionStatus === 'needsAttention' ||
      current.sendCancelled ||
      current.turn.outcome !== null ||
      (current.goalStatus !== 'active' &&
        current.task !== null &&
        isRuntimeTaskAuthoritativeCompletion(current.task)))
  )
}

export function consumeRuntimeTaskLifecycleBlock(
  blockedSnapshots: Map<string, RuntimeTaskLifecycleSnapshot | null>,
  key: string,
  current: RuntimeTaskLifecycleSnapshot | null
): boolean {
  if (!blockedSnapshots.has(key)) return true
  const blocked = blockedSnapshots.get(key) ?? null
  if (!runtimeTaskLifecycleTransitionChanged(blocked, current)) return false
  blockedSnapshots.delete(key)
  return true
}

function isTerminalTurnStatus(status: string | null | undefined): boolean {
  const normalized = status?.replace(/[_-]/g, '').trim().toLowerCase()
  return Boolean(
    normalized &&
    [
      'done',
      'complete',
      'completed',
      'failed',
      'error',
      'cancelled',
      'canceled',
      'interrupted',
    ].includes(normalized)
  )
}

function terminalTurnOutcome(
  status: string | null | undefined
): 'succeeded' | 'failed' | 'cancelled' {
  const normalized = status?.replace(/[_-]/g, '').trim().toLowerCase()
  if (normalized === 'failed' || normalized === 'error') return 'failed'
  if (normalized === 'cancelled' || normalized === 'canceled' || normalized === 'interrupted') {
    return 'cancelled'
  }
  return 'succeeded'
}

function collectRuntimeWorkspaces(runtimeWork: RuntimeWorkListResponse): RuntimeDeviceWorkspace[] {
  return [
    ...runtimeWork.chats,
    ...runtimeWork.projects.flatMap(project => project.deviceWorkspaces),
  ]
}

function getRuntimeTaskAddress(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): RuntimeTaskAddress {
  return {
    deviceId: workspace.deviceId,
    taskId: task.taskId,
    ...(task.runtime !== 'codex' ? { runtime: task.runtime } : {}),
    threadId: task.threadId,
    workspacePath: task.workspacePath || workspace.workspacePath,
    runtimeHandle: task.runtimeHandle,
  }
}
