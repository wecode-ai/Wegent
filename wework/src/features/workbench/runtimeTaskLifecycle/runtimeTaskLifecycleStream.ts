import {
  notifyRuntimeMessageSequenceChanged,
  refreshPendingRuntimeSequenceTransfers,
} from '@/features/workbench/runtimeMessageSequenceStore'
import {
  beginTerminalTranscriptRead,
  hasRuntimeTranscriptAuthority,
} from '../runtimeConversationCacheStore'
import { synchronizeRuntimeConversation } from '../runtimeConversationSynchronization'
import { hasSettledRuntimeReply } from '@wegent/chat-core/runtime-stream-handlers'
import { isOtherRuntimeTurn } from '@wegent/chat-core/conversation-queue'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import { isRuntimeChatStreamDebugEnabled } from '@/stream/runtimeStreamDiagnostics'
import { isStandInIdentityTask } from '@/lib/runtime-task-visibility'
import { syncRuntimeGoal } from '@/features/workbench/runtimeTaskLifecycle/goalSynchronization'
import {
  createExecutorClientForWorkbenchServices,
  type WorkbenchServices,
} from '../workbenchServices'
import {
  beginRuntimeGoalSnapshot,
  getRuntimeConversationMetadata,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationTurns,
  isRuntimeGoalSnapshotCurrent,
  reconcileRuntimeConversationQueueAfterTransportReplacement,
  runtimeConversationKey,
  setRuntimeConversationHandoffSegments,
} from '../runtimeConversationCache'
import { subscribeSystemResume } from '@/desktop/systemResume'
import {
  RUNTIME_SETTLEMENT_TRANSCRIPT_PAGE_SIZE,
  type RuntimeTaskLifecycleStore,
} from './RuntimeTaskLifecycleStore'
import { isRuntimePaneTranscriptConfirmedIdle } from './projection'
import { getRuntimeTaskLifecycleKey } from './RuntimeTaskMachine'
import { taskSnapshotReader } from './projectTaskSnapshot'
import type { RuntimeGoal, RuntimeTaskAddress } from '@/types/api'
import type { RequestUserInputPayload } from '@/components/chat/RequestUserInputCard'
import {
  hasRequestUserInputResponse,
  isAsyncRequestUserInputPayload,
} from '@/components/chat/requestUserInputMessages'

function pendingRequestUserInputBlockPayload(payload: {
  block: { type: string; status?: string; renderPayload?: unknown; render_payload?: unknown }
}): RequestUserInputPayload | null {
  if (payload.block.type !== 'tool' || payload.block.status === 'error') return null
  const renderPayload = payload.block.renderPayload ?? payload.block.render_payload
  if (!renderPayload || typeof renderPayload !== 'object' || Array.isArray(renderPayload)) {
    return null
  }
  const request = renderPayload as RequestUserInputPayload
  return request.kind === 'request_user_input' && !hasRequestUserInputResponse(request)
    ? request
    : null
}

type ReconciliationReason = 'event_lagged' | 'runtime_replaced' | 'system_resume' | 'retry'
const RECOVERY_CONCURRENCY = 2
const RECOVERY_RETRY_DELAY_MS = 1_000
const RECOVERY_MAX_RETRY_DELAY_MS = 30_000
// A missed terminal notification must not leave an active pane streaming forever.
const ACTIVE_TURN_SETTLEMENT_CHECK_MS = 5_000

interface LifecycleEventPayload {
  task?: import('@/types/api').RuntimeTaskSummary | null
  taskId?: string
  subtaskId?: string
  deviceId?: string
}

function matchingLifecycleAddress(
  store: RuntimeTaskLifecycleStore,
  payload: LifecycleEventPayload
): RuntimeTaskAddress | null {
  if (!payload.taskId) return null
  if (payload.deviceId) {
    const address = { deviceId: payload.deviceId, taskId: payload.taskId }
    return store.getTask(address)?.address ?? address
  }
  return store.getTaskAddressById(payload.taskId)
}

interface InterruptedRecovery {
  reason: ReconciliationReason | null
  addresses: RuntimeTaskAddress[]
  refreshWorkList: boolean
}

interface SettlementGoalRead {
  address: RuntimeTaskAddress
  goal: RuntimeGoal
  retryTimer: ReturnType<typeof setTimeout> | null
}

/** Retain interrupted recovery when a committed route replaces its transport. */
export function createRuntimeTaskLifecycleStream(store: RuntimeTaskLifecycleStore) {
  const interruptedRecovery: InterruptedRecovery = {
    reason: null,
    addresses: [],
    refreshWorkList: false,
  }
  const settlementGoalReads = new Map<string, SettlementGoalRead>()
  let currentServices: WorkbenchServices | undefined
  let release: (() => void) | undefined
  function start(services: WorkbenchServices) {
    const executorClient = createExecutorClientForWorkbenchServices(services)
    const readTaskSnapshot = (address: RuntimeTaskAddress) =>
      taskSnapshotReader(
        address,
        store,
        executorClient.runtime.getRuntimeTask,
        services.readProjectRuntimeTaskSnapshot
      )
    const recoverRuntimeConnections = services.recoverRuntimeConnections
    let disposed = false
    const reads = new AbortController()
    let reconciliation: Promise<void> | null = null
    let pendingReason: ReconciliationReason | null = null
    let activeReason: ReconciliationReason | null = null
    let recoveringAddresses: RuntimeTaskAddress[] = []
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let retryAttempt = 0
    let retryWorkList = interruptedRecovery.refreshWorkList
    let refreshingWorkList = false
    interruptedRecovery.refreshWorkList = false
    const replacedAddresses = interruptedRecovery.addresses.splice(0)
    const diagnose = (stage: string, details: Record<string, unknown> = {}) => {
      if (import.meta.env.VITE_WEWORK_E2E === 'true') {
        logRuntimeTaskCreateStage('lifecycle-reconciliation', { phase: stage, ...details }, 'debug')
      }
    }
    diagnose('subscribed')

    const reconcileRuntimeGoal = async (
      address: RuntimeTaskAddress,
      reason: ReconciliationReason | 'active_turn_lookup'
    ) => {
      const getRuntimeGoal = executorClient.runtime.getRuntimeGoal
      if (typeof getRuntimeGoal !== 'function') return true
      const snapshotVersion = beginRuntimeGoalSnapshot(address)
      try {
        const response = await getRuntimeGoal({ address })
        if (
          disposed ||
          !response.accepted ||
          !isRuntimeGoalSnapshotCurrent(address, snapshotVersion)
        ) {
          return true
        }
        const goal = response.goal ?? null
        syncRuntimeGoal(store, address, goal)
        return true
      } catch (error) {
        if (disposed || !isRuntimeGoalSnapshotCurrent(address, snapshotVersion)) return true
        console.warn('[Wework] Runtime Goal reconciliation failed', {
          reason,
          deviceId: address.deviceId,
          taskId: address.taskId,
          error,
        })
        return !isRetryableRecoveryError(error)
      }
    }

    const readSettlementGoal = async (key: string, read: SettlementGoalRead, attempt = 0) => {
      const { address, goal } = read
      const stillNeedsRead =
        store.getTask(address)?.goalStatus === null &&
        getRuntimeConversationMetadata(address).goal === goal
      const settled =
        !stillNeedsRead ||
        (await reconcileRuntimeGoal(address, attempt === 0 ? 'active_turn_lookup' : 'retry'))
      if (disposed || settlementGoalReads.get(key) !== read) return
      if (settled) {
        settlementGoalReads.delete(key)
        return
      }
      read.retryTimer = setTimeout(() => {
        read.retryTimer = null
        void readSettlementGoal(key, read, attempt + 1)
      }, recoveryRetryDelay(attempt))
    }

    const reconcileRuntimeTask = async (
      address: RuntimeTaskAddress,
      reason: ReconciliationReason
    ): Promise<boolean> => {
      const getTask = readTaskSnapshot(address)
      if (!getTask) return true
      const expectedSnapshot = store.getTask(address)
      try {
        const task = await getTask({ signal: reads.signal })
        if (!disposed && task) store.syncRuntimeTask(address, task, expectedSnapshot)
        return true
      } catch (error) {
        if (disposed) return true
        console.warn('[Wework] Runtime task reconciliation failed', {
          reason,
          deviceId: address.deviceId,
          taskId: address.taskId,
          error,
        })
        return !isRetryableRecoveryError(error)
      }
    }

    const reconcileRuntimeTranscript = async (
      address: RuntimeTaskAddress,
      reason: ReconciliationReason
    ): Promise<boolean> => {
      try {
        const queriedClientUserMessageIds = getRuntimeConversationQueuedMessages(address)
          .filter(message => message.status === 'sending')
          .map(message => message.id)
        diagnose('transcript-start', {
          reason,
          taskId: address.taskId,
          receiptCount: queriedClientUserMessageIds.length,
        })
        const transcript = await synchronizeRuntimeConversation(
          (request, options) => executorClient.runtime.getRuntimeTranscript(request, options),
          address,
          {
            authorityScope: store.notificationScope,
            limit: RUNTIME_SETTLEMENT_TRANSCRIPT_PAGE_SIZE,
            signal: reads.signal,
            ...(queriedClientUserMessageIds.length
              ? { reconcileClientUserMessageIds: queriedClientUserMessageIds }
              : {}),
          }
        )
        if (disposed) return true
        store.syncTranscript(address, transcript)
        if (queriedClientUserMessageIds.length) {
          const acceptedClientUserMessageIds = transcript.acceptedClientUserMessageIds
          const queried = new Set(queriedClientUserMessageIds)
          const receiptsValid =
            Array.isArray(acceptedClientUserMessageIds) &&
            acceptedClientUserMessageIds.every(id => queried.has(id))
          if (receiptsValid) {
            reconcileRuntimeConversationQueueAfterTransportReplacement(address, transcript.turns, {
              acceptedClientUserMessageIds,
            })
          }
          const unconfirmed = getRuntimeConversationQueuedMessages(address).filter(
            message => message.status === 'sending' && queried.has(message.id)
          )
          if (!receiptsValid || unconfirmed.length) {
            console.warn('[Wework] Runtime message receipt confirmation unavailable', {
              taskId: address.taskId,
              reason: 'Incomplete acceptance evidence; pending sends remain unconfirmed',
              pendingCount: unconfirmed.length,
            })
          }
        }
        // Apply message acceptance evidence before reconciling the Goal after a reconnect.
        return reconcileRuntimeGoal(address, reason)
      } catch (error) {
        if (disposed) return true
        console.warn('[Wework] Runtime transcript reconciliation failed', {
          reason,
          deviceId: address.deviceId,
          taskId: address.taskId,
          error,
        })
        return !isRetryableRecoveryError(error)
      }
    }

    const runReconciliation = async (initialReason: ReconciliationReason) => {
      let reason: typeof pendingReason = initialReason
      while (!disposed && reason) {
        const reconciliationReason = reason
        activeReason = reason
        pendingReason = null
        const retained = replacedAddresses.splice(0)
        const recoveryAddresses =
          reason === 'retry' ? retained : runtimeRecoveryAddresses(store, retained)
        recoveringAddresses = []
        const visited = new Set(recoveryAddresses.map(runtimeConversationKey))
        const failed: RuntimeTaskAddress[] = []
        const refreshWorkList = reason !== 'retry' || retryWorkList
        retryWorkList = false
        refreshingWorkList = refreshWorkList
        // Catalog reads must not block recovery on another execution device.
        const workList = refreshWorkList
          ? executorClient.runtime
              .listRuntimeWork()
              .then(runtimeWork => {
                if (disposed) return []
                store.syncRuntimeWork(runtimeWork)
                return runtimeRecoveryAddresses(store).filter(
                  address => !visited.has(runtimeConversationKey(address))
                )
              })
              .catch(error => {
                if (!disposed) {
                  retryWorkList = isRetryableRecoveryError(error)
                  console.warn('[Wework] Runtime task lifecycle reconciliation failed', {
                    reason: reconciliationReason,
                    error,
                  })
                }
                return []
              })
              .finally(() => {
                refreshingWorkList = false
              })
          : Promise.resolve([])
        const recoverAddresses = async (addresses: RuntimeTaskAddress[]) => {
          recoveringAddresses.push(...addresses)
          let nextAddress = 0
          const recoverNext = async () => {
            while (!disposed && nextAddress < addresses.length) {
              const address = addresses[nextAddress++]
              refreshPendingRuntimeSequenceTransfers(address)
              const results = await Promise.all([
                reconcileRuntimeTask(address, reconciliationReason),
                reconcileRuntimeTranscript(address, reconciliationReason),
              ])
              if (results.includes(false)) failed.push(address)
            }
          }
          await Promise.all(
            Array.from({ length: Math.min(RECOVERY_CONCURRENCY, addresses.length) }, recoverNext)
          )
        }
        await recoverAddresses(recoveryAddresses)
        await recoverAddresses(await workList)
        recoveringAddresses = []
        if (!disposed && (failed.length || retryWorkList)) {
          replacedAddresses.push(...failed)
          if (!pendingReason) {
            retryTimer = setTimeout(() => {
              retryTimer = null
              reconcile('retry')
            }, recoveryRetryDelay(retryAttempt++))
          }
        } else {
          retryAttempt = 0
        }
        reason = pendingReason
      }
      activeReason = null
    }

    const reconcile = (reason: ReconciliationReason) => {
      diagnose('requested', { reason, disposed, alreadyRunning: Boolean(reconciliation) })
      if (disposed) return
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      if (reconciliation) {
        pendingReason = reason
        return
      }
      reconciliation = runReconciliation(reason).finally(() => {
        reconciliation = null
        if (!disposed && pendingReason) reconcile(pendingReason)
      })
    }

    const unsubscribeSystemResume = subscribeSystemResume(() => {
      void Promise.resolve()
        .then(() => recoverRuntimeConnections?.())
        .catch(error => {
          console.warn('[Wework] Runtime transport recovery after system resume failed', error)
        })
        .finally(() => reconcile('system_resume'))
    })

    const settleMatchingTask = (
      payload: LifecycleEventPayload,
      outcome: 'succeeded' | 'failed' | 'cancelled'
    ): { address: RuntimeTaskAddress; settled: boolean; terminalTurnId: string | null } | null => {
      const address = matchingLifecycleAddress(store, payload)
      if (!address) return null
      const terminalTurnId = payload.subtaskId?.trim() || null
      if (terminalTurnId) store.settleFirstTurn(address, terminalTurnId, outcome)
      const currentTurnId = store.getTask(address)?.turn.id
      const terminalTurnIsPrior = Boolean(
        terminalTurnId &&
        currentTurnId &&
        terminalTurnId !== currentTurnId &&
        store.isPriorTurn(address, terminalTurnId)
      )
      return store.batch(() => {
        if (payload.task && !terminalTurnIsPrior) store.syncRuntimeTask(address, payload.task)
        const activeTurnId = store.getTask(address)?.turn.id
        if (isOtherRuntimeTurn(activeTurnId, terminalTurnId)) {
          return { address, settled: false, terminalTurnId }
        }
        store.turnSettled(address, terminalTurnId, outcome)
        return { address, settled: true, terminalTurnId }
      })
    }

    const readTerminalTranscript = async (
      address: RuntimeTaskAddress,
      outcome?: 'succeeded' | 'failed' | 'cancelled',
      terminalTurnId?: string | null,
      hasAuthoritativeTask = false
    ) => {
      const expectedSnapshot = store.getTask(address)
      const terminalTurnIsPrior = Boolean(
        terminalTurnId && store.isPriorTurn(address, terminalTurnId)
      )
      // Execution ownership is independent of the turn body and may outlive a Goal turn.
      // Confirm it through the owning executor without waiting for history projection.
      const getTask = readTaskSnapshot(address)
      if (
        getTask &&
        !terminalTurnIsPrior &&
        (!hasAuthoritativeTask || expectedSnapshot?.execution.running)
      ) {
        void getTask({ signal: reads.signal })
          .then(task => {
            if (
              !disposed &&
              task &&
              !didStartNewerTurn(expectedSnapshot, store.getTask(address), terminalTurnId)
            ) {
              store.syncRuntimeTask(address, task, expectedSnapshot)
            }
          })
          .catch(error => {
            if (!disposed)
              console.warn('[Wework] Runtime terminal task lookup failed', {
                taskId: address.taskId,
                error,
              })
          })
      }
      // A terminal task and live assistant body do not prove native history completeness.
      if (
        hasAuthoritativeTask &&
        hasRuntimeTranscriptAuthority(address, terminalTurnId, outcome, store.notificationScope)
      ) {
        if (isRuntimeChatStreamDebugEnabled())
          logRuntimeTaskCreateStage('terminal-transcript-authority', {
            taskId: address.taskId,
            terminalTurnId,
            outcome,
          })
        return
      }
      const finishTranscriptRead =
        outcome === 'succeeded' &&
        terminalTurnId &&
        !terminalTurnIsPrior &&
        isStandInIdentityTask(expectedSnapshot?.task ?? address)
          ? beginTerminalTranscriptRead(address, terminalTurnId, store.notificationScope)
          : undefined
      try {
        const transcript = await synchronizeRuntimeConversation(
          (request, options) => executorClient.runtime.getRuntimeTranscript(request, options),
          address,
          {
            authorityScope: store.notificationScope,
            limit: RUNTIME_SETTLEMENT_TRANSCRIPT_PAGE_SIZE,
            signal: reads.signal,
          }
        )
        if (isRuntimeChatStreamDebugEnabled())
          logRuntimeTaskCreateStage('terminal-transcript-read', {
            taskId: address.taskId,
            terminalTurnId,
            outcome,
            turns: transcript.turns.map(turn => ({ id: turn.id, status: turn.status })),
          })
        if (disposed) return
        const currentSnapshot = store.getTask(address)
        if (
          didStartNewerTurn(expectedSnapshot, currentSnapshot, terminalTurnId) ||
          (currentSnapshot?.turn.active &&
            terminalTurnId &&
            store.isPriorTurn(address, terminalTurnId))
        ) {
          return
        }
        store.syncTranscript(address, transcript)
        if (outcome && isRuntimePaneTranscriptConfirmedIdle(transcript)) {
          store.turnSettled(address, null, outcome)
        }
      } catch (error) {
        if (disposed) return
        console.warn('[Wework] Runtime terminal transcript reconciliation failed', {
          deviceId: address.deviceId,
          taskId: address.taskId,
          error,
        })
      } finally {
        finishTranscriptRead?.()
      }
    }

    const terminalReconciliations = new Map<string, Promise<void>>()
    const reconcileTerminalTranscript = (
      address: RuntimeTaskAddress,
      outcome: 'succeeded' | 'failed' | 'cancelled',
      terminalTurnId: string | null,
      hasAuthoritativeTask: boolean
    ) => {
      if (disposed) return Promise.resolve()
      const execution = store.getTask(address)?.task?.executionState
      const key = JSON.stringify([
        address.deviceId,
        address.taskId,
        address.threadId,
        address.projectSession?.projectId,
        address.projectSession?.issueId,
        execution?.epoch,
        terminalTurnId,
        outcome,
        hasAuthoritativeTask,
      ])
      const existing = terminalReconciliations.get(key)
      if (existing) return existing
      const pending = readTerminalTranscript(
        address,
        outcome,
        terminalTurnId,
        hasAuthoritativeTask
      ).finally(() => {
        if (terminalReconciliations.get(key) === pending) terminalReconciliations.delete(key)
      })
      terminalReconciliations.set(key, pending)
      return pending
    }

    const settlementChecks = new Map<
      string,
      { timer: ReturnType<typeof setTimeout>; deadline: number }
    >()
    const checkingSettlements = new Set<string>()
    const clearSettlementCheck = (key: string) => {
      const pending = settlementChecks.get(key)
      if (!pending) return
      clearTimeout(pending.timer)
      settlementChecks.delete(key)
    }
    const watchActiveTurnSettlement = (requestedAddress: RuntimeTaskAddress) => {
      if (disposed) return
      const canonicalAddress = store.getTask(requestedAddress)?.address ?? requestedAddress
      const address = requestedAddress.projectSession
        ? { ...canonicalAddress, projectSession: requestedAddress.projectSession }
        : canonicalAddress
      const getTask = readTaskSnapshot(address)
      if (!getTask) return
      const key = getRuntimeTaskLifecycleKey(address)
      if (settlementChecks.has(key) || checkingSettlements.has(key)) return

      const check = async () => {
        const pending = settlementChecks.get(key)
        if (!pending || disposed) return
        const remaining = pending.deadline - performance.now()
        if (remaining > 0) {
          pending.timer = setTimeout(check, Math.ceil(remaining))
          return
        }
        settlementChecks.delete(key)
        checkingSettlements.add(key)
        const expected = store.getTask(address)
        try {
          if (!expected?.turn.active) return
          const task = await getTask({ signal: reads.signal })
          if (disposed) return
          if (task) store.syncRuntimeTask(address, task, expected)
          const current = store.getTask(address)
          if (
            task?.goalStatus === null &&
            expected.goalStatus !== null &&
            current?.goalStatus === null
          ) {
            // A task lookup can see a clear before the Goal notification reaches the pane.
            const paneGoal = getRuntimeConversationMetadata(address).goal
            const previousRead = settlementGoalReads.get(key)
            if (paneGoal && paneGoal.threadId !== 'pending' && previousRead?.goal !== paneGoal) {
              if (previousRead?.retryTimer != null) clearTimeout(previousRead.retryTimer)
              const read = { address, goal: paneGoal, retryTimer: null }
              settlementGoalReads.set(key, read)
              void readSettlementGoal(key, read)
            }
          }
        } catch (error) {
          if (disposed) return
          console.warn('[Wework] Runtime turn settlement check failed', {
            deviceId: address.deviceId,
            taskId: address.taskId,
            error,
          })
        } finally {
          checkingSettlements.delete(key)
          if (!disposed && store.getTask(address)?.turn.active) {
            watchActiveTurnSettlement(address)
          }
        }
      }

      settlementChecks.set(key, {
        deadline: performance.now() + ACTIVE_TURN_SETTLEMENT_CHECK_MS,
        timer: setTimeout(check, ACTIVE_TURN_SETTLEMENT_CHECK_MS),
      })
    }

    const observeTurnProgress = (payload: LifecycleEventPayload) => {
      if (!payload.deviceId || !payload.taskId || !payload.subtaskId) return
      const task = store.getTask({ deviceId: payload.deviceId, taskId: payload.taskId })
      if (!task?.turn.active || task.turn.id !== payload.subtaskId) return
      const pending = settlementChecks.get(task.key)
      if (pending) pending.deadline = performance.now() + ACTIVE_TURN_SETTLEMENT_CHECK_MS
    }

    const unsubscribeStore = store.subscribeTaskChanges((keys, before, after) => {
      for (const key of keys) {
        const previous = before.get(key)
        const current = after.get(key)
        if (previous && !current?.turn.active) clearSettlementCheck(previous.key)
        if (current?.turn.active) watchActiveTurnSettlement(current.address)
        const execution = current?.task?.executionState
        const turnId = execution?.latestTurnId
        const turnOutcome = execution?.outcome
        const outcome = turnOutcome ?? execution?.executionOutcome
        if (
          current &&
          (previous?.turn.active !== current.turn.active ||
            previous?.turn.latestId !== current.turn.latestId ||
            previous?.turn.outcome !== current.turn.outcome) &&
          isRuntimeChatStreamDebugEnabled()
        )
          logRuntimeTaskCreateStage('terminal-transcript-candidate', {
            taskId: current.address.taskId,
            previousTurn: previous?.turn,
            currentTurn: current.turn,
            turnId,
            outcome,
          })
        // A task-list snapshot can report a completed turn before its start or
        // response events arrive. Reconcile once when the authoritative turn advances.
        if (
          previous &&
          current &&
          !current.sendCancelled &&
          (previous.turn.active ||
            (previous.turn.latestId !== turnId && store.getCurrentTask()?.key === current.key)) &&
          !current.turn.active &&
          turnId &&
          outcome &&
          current.turn.latestId === turnId
        ) {
          if (turnOutcome) store.settleFirstTurn(current.address, turnId, turnOutcome)
          void reconcileTerminalTranscript(current.address, outcome, turnId, true)
        }
      }
    })
    // Restored active turns may not replay a start event after a renderer reload.
    for (const address of store.getActiveTurnAddresses()) watchActiveTurnSettlement(address)

    const unsubscribe = services.chatStream.subscribe({
      onRuntimeSupervisorUpdated: payload => {
        const address = matchingLifecycleAddress(store, payload)
        if (address && payload.task) store.syncRuntimeTask(address, payload.task)
      },
      onRuntimeTaskHandoff: payload => {
        const address = matchingLifecycleAddress(store, payload)
        if (!address) return
        if (payload.task) store.syncRuntimeTask(address, payload.task)
        if (payload.segments && payload.segments.length > 0) {
          setRuntimeConversationHandoffSegments(address, payload.segments)
        } else if (payload.segment) {
          setRuntimeConversationHandoffSegments(address, [payload.segment])
        }
      },
      onRuntimeTurnUpdated: payload => {
        const address = matchingLifecycleAddress(store, payload)
        if (!address) return
        if (payload.task) store.syncRuntimeTask(address, payload.task)
        if (payload.status === 'started') watchActiveTurnSettlement(address)
      },
      onChatStart: payload => {
        const address = matchingLifecycleAddress(store, payload)
        if (!address) return
        const turnId = payload.subtaskId?.trim() || null
        if (turnId && payload.runtimeGeneratedUserMessage && !payload.task?.executionState) {
          const turn = store.getTask(address)?.turn
          if (
            (turn?.latestId === turnId && turn.outcome) ||
            (turn?.latestId !== turnId && store.isPriorTurn(address, turnId)) ||
            hasSettledRuntimeReply(getRuntimeConversationTurns(address), turnId)
          )
            return
        }
        store.batch(() => {
          if (payload.task) store.syncRuntimeTask(address, payload.task)
          store.turnStarted(address, turnId, payload.clientUserMessageId)
        })
        watchActiveTurnSettlement(address)
      },
      onChatChunk: observeTurnProgress,
      onBlockUpdated: payload => {
        if (payload.contentDelta || payload.toolOutputDelta) observeTurnProgress(payload)
      },
      onBlockCreated: payload => {
        observeTurnProgress(payload)
        const request = pendingRequestUserInputBlockPayload(payload)
        if (!request) return
        const address = matchingLifecycleAddress(store, payload)
        if (!address) return
        store.userInputRequested(
          address,
          isAsyncRequestUserInputPayload(request) ? 'async' : undefined
        )
      },
      onChatDone: payload => {
        const match = settleMatchingTask(payload, 'succeeded')
        if (!match) return
        if (match.settled) clearSettlementCheck(getRuntimeTaskLifecycleKey(match.address))
        void reconcileTerminalTranscript(
          match.address,
          'succeeded',
          match.terminalTurnId,
          Boolean(payload.task)
        )
      },
      onChatError: payload => {
        const match = settleMatchingTask(
          payload,
          isCancelledTerminalEvent(payload) ? 'cancelled' : 'failed'
        )
        if (!match) return
        if (match.settled) clearSettlementCheck(getRuntimeTaskLifecycleKey(match.address))
        void reconcileTerminalTranscript(
          match.address,
          isCancelledTerminalEvent(payload) ? 'cancelled' : 'failed',
          match.terminalTurnId,
          Boolean(payload.task)
        )
      },
      onRuntimeMessageSequenceChanged: notifyRuntimeMessageSequenceChanged,
      onRuntimeEventLagged: payload => {
        console.warn('[Wework] Runtime event stream lagged; reconciling task state', payload)
        reconcile('event_lagged')
      },
      onRuntimeTransportReplaced: () => {
        terminalReconciliations.clear()
        replacedAddresses.push(...store.invalidateNativeExecutions())
        reconcile('runtime_replaced')
      },
    })

    if (interruptedRecovery.reason) {
      const reason = interruptedRecovery.reason
      interruptedRecovery.reason = null
      reconcile(reason)
    }
    for (const [key, read] of settlementGoalReads) void readSettlementGoal(key, read)

    return () => {
      diagnose('disposed', { reconciliationPending: Boolean(reconciliation), pendingReason })
      if (activeReason || pendingReason || retryTimer !== null) {
        interruptedRecovery.reason = pendingReason ?? activeReason ?? 'retry'
        interruptedRecovery.addresses = [...recoveringAddresses, ...replacedAddresses]
        interruptedRecovery.refreshWorkList = retryWorkList || refreshingWorkList
      }
      disposed = true
      if (retryTimer !== null) clearTimeout(retryTimer)
      for (const read of settlementGoalReads.values()) {
        if (read.retryTimer !== null) clearTimeout(read.retryTimer)
        read.retryTimer = null
      }
      for (const { timer } of settlementChecks.values()) clearTimeout(timer)
      settlementChecks.clear()
      checkingSettlements.clear()
      reads.abort()
      unsubscribeStore()
      unsubscribeSystemResume()
      unsubscribe()
    }
  }
  return {
    observe(services: WorkbenchServices) {
      if (currentServices === services) return
      release?.()
      currentServices = services
      release = start(services)
    },
    disconnect() {
      release?.()
      release = undefined
      currentServices = undefined
    },
  }
}

function recoveryRetryDelay(attempt: number): number {
  return Math.min(RECOVERY_RETRY_DELAY_MS * 2 ** Math.min(attempt, 5), RECOVERY_MAX_RETRY_DELAY_MS)
}

function didStartNewerTurn(
  expected: ReturnType<RuntimeTaskLifecycleStore['getTask']>,
  current: ReturnType<RuntimeTaskLifecycleStore['getTask']>,
  terminalTurnId: string | null | undefined
): boolean {
  // A newly submitted action is active before its first stream event arrives.
  if (!current || !current.turn.active) return false
  if (terminalTurnId && current.turn.id === terminalTurnId) return false
  return expected?.turn.phase !== current.turn.phase || expected.turn.id !== current.turn.id
}

function isRetryableRecoveryError(error: unknown): boolean {
  return !(error && typeof error === 'object' && 'retryable' in error && error.retryable === false)
}

function runtimeRecoveryAddresses(
  store: RuntimeTaskLifecycleStore,
  retained: RuntimeTaskAddress[] = []
): RuntimeTaskAddress[] {
  const snapshot = store.getSnapshot()
  const addresses = new Map(retained.map(address => [runtimeConversationKey(address), address]))
  const current = store.getCurrentTask()
  if (current) addresses.set(runtimeConversationKey(current.address), current.address)
  for (const key of snapshot.runningTaskKeys) {
    const lifecycle = snapshot.tasks.get(key)
    if (lifecycle) {
      addresses.set(runtimeConversationKey(lifecycle.address), lifecycle.address)
    }
  }
  return [...addresses.values()]
}

function isCancelledTerminalEvent(payload: { error: string; type?: string }): boolean {
  const error = payload.error.trim().toLowerCase()
  const type = payload.type?.trim().toLowerCase()
  return [error, type].some(value =>
    value ? ['interrupted', 'cancelled', 'canceled', 'aborted'].includes(value) : false
  )
}
