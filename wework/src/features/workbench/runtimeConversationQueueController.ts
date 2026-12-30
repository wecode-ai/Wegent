import i18n from '@/i18n'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  appendAcceptedRuntimeConversationMessage,
  beginRuntimeConversationOperation,
  cacheRuntimeConversationQueuedMessages,
  cacheRuntimeConversationQueuePaused,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuePaused,
  getRuntimeConversationQueueDiagnosticSnapshotByKey,
  removeRuntimeConversationTurn,
  runtimeConversationKey,
  runtimeConversationMessageHasStartedTurn,
  settleRuntimeConversationAcceptedMessage,
  subscribeRuntimeConversation,
} from './runtimeConversationCache'
import { isRuntimeTaskBusyError } from './runtimePaneStatus'
import {
  confirmRuntimeSequenceTransfer,
  hasPendingRuntimeMessageSequence,
  hasObservedRuntimeSequenceTransfer,
  retainRuntimeMessageSequence,
} from './runtimeMessageSequenceStore'
import { logRuntimeQueueStage } from './runtimeQueueDiagnostics'
import {
  createRuntimeQueuedUserMessage,
  isPendingHandoffRetry,
  retainRuntimeQueuedMessage,
  sendRuntimeQueuedMessage,
  type RuntimeQueuedMessageSenderDependencies,
} from './runtimeQueuedMessageSender'
import {
  consumeRuntimeTaskLifecycleBlock,
  runtimeTaskLifecycleTransitionChanged,
  type RuntimeTaskLifecycleSnapshot,
} from './runtimeTaskLifecycle'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { runtimeStartupFailure } from './runtimeTaskLifecycle/projection'

interface QueueDependencies extends RuntimeQueuedMessageSenderDependencies {
  lifecycleStore: RuntimeTaskLifecycleStore
}

type ConversationOperation = ReturnType<typeof beginRuntimeConversationOperation>

// Hidden React Activity trees can retain a controller after effect cleanup. Preserve that
// identity without retaining drained tasks that no view or subscription still references.
const controllers = new Map<string, WeakRef<RuntimeConversationQueueController>>()
const collectedControllers = new FinalizationRegistry<string>(key => {
  if (!controllers.get(key)?.deref()) controllers.delete(key)
})

export function getRuntimeConversationQueueController(address: RuntimeTaskAddress) {
  const key = runtimeConversationKey(address)
  let controller = controllers.get(key)?.deref()
  if (!controller) {
    controller = new RuntimeConversationQueueController(address)
    controllers.set(key, new WeakRef(controller))
    collectedControllers.register(controller, key)
  }
  controller.address = address
  return controller
}

export function resetRuntimeConversationQueueControllersForTests(): void {
  for (const controller of controllers.values()) controller.deref()?.dispose()
  controllers.clear()
}

// A pending queue owns its subscriptions and transport until it drains. Pane cleanup only
// detaches the view; it cannot stop an already enrolled task from advancing.
class RuntimeConversationQueueController {
  readonly busyBlocks = new Map<string, RuntimeTaskLifecycleSnapshot | null>()
  private bindings = new Map<symbol, QueueDependencies>()
  private dependencies: QueueDependencies | null = null
  private unsubscribeConversation: (() => void) | null = null
  private unsubscribeLifecycle: (() => void) | null = null
  private releaseSequence: (() => void) | undefined
  private scheduled = false
  private readonly inFlight = new Map<string, ConversationOperation>()
  private cancellationOperation: ConversationOperation | null = null
  private pauseRevision = 0
  private lastDispatchDiagnostic: string | null = null
  private pendingResume: {
    previousLifecycle: RuntimeTaskLifecycleSnapshot | null
    observedManualTurn: boolean
    operation: ConversationOperation
  } | null = null

  address: RuntimeTaskAddress

  constructor(address: RuntimeTaskAddress) {
    this.address = address
  }

  attach(dependencies: QueueDependencies): () => void {
    const token = Symbol('runtime-task-queue')
    this.bindings.set(token, dependencies)
    this.useDependencies(dependencies)
    this.unsubscribeConversation ??= subscribeRuntimeConversation(
      this.address,
      (_action, coalesced) => {
        // Streaming content does not change an attached, empty queue.
        if (
          coalesced &&
          this.bindings.size > 0 &&
          this.inFlight.size === 0 &&
          !this.pendingResume &&
          this.messages().length === 0
        )
          return
        this.schedule()
      }
    )
    this.log('queue-controller-attached', null)
    this.schedule()
    return () => {
      this.bindings.delete(token)
      const remaining = [...this.bindings.values()].at(-1)
      if (remaining) this.useDependencies(remaining)
      this.log('queue-controller-detached', null)
      const snapshot = getRuntimeConversationQueueDiagnosticSnapshotByKey(
        runtimeConversationKey(this.address)
      )
      if (this.bindings.size === 0 && (this.inFlight.size > 0 || snapshot.queueLength > 0)) {
        this.log('queue-controller-retained', null)
      }
      this.disposeIfUnused()
    }
  }

  resumeAfterTurn(previousLifecycle: RuntimeTaskLifecycleSnapshot | null): void {
    this.cancelResumeAfterTurn()
    this.pendingResume = {
      previousLifecycle,
      observedManualTurn: false,
      operation: beginRuntimeConversationOperation(this.address),
    }
  }

  cancelResumeAfterTurn(): void {
    this.pauseRevision += 1
    this.pendingResume?.operation.dispose()
    this.pendingResume = null
    this.cancellationOperation?.dispose()
    this.cancellationOperation = null
  }

  pauseForCancellation(): () => void {
    const previousPaused = getRuntimeConversationQueuePaused(this.address)
    const previousResume = this.pendingResume
    this.cancelResumeAfterTurn()
    const shouldPause =
      previousResume ||
      this.messages().some(
        message =>
          !message.runtimeQueued && (message.status === 'queued' || message.status === 'sending')
      )
    if (!previousPaused && !shouldPause) return () => {}
    const operation = beginRuntimeConversationOperation(this.address)
    this.cancellationOperation = operation
    const revision = this.pauseRevision
    cacheRuntimeConversationQueuePaused(this.address, true)
    return () => {
      if (
        this.pauseRevision !== revision ||
        !operation.isCurrent() ||
        !getRuntimeConversationQueuePaused(this.address)
      )
        return
      this.cancelResumeAfterTurn()
      if (previousResume) {
        this.pendingResume = {
          ...previousResume,
          operation: beginRuntimeConversationOperation(this.address),
        }
      }
      cacheRuntimeConversationQueuePaused(this.address, previousPaused)
      this.schedule()
    }
  }

  async send(
    message: RuntimePaneQueuedMessage,
    settleOnAcceptance = false,
    silentBusyRetry = false
  ): Promise<boolean> {
    this.clearInvalidatedRequest()
    const dependencies = this.dependencies
    const asyncAnswer = message.requestUserInputResponse?.delivery === 'async'
    if (!dependencies || (asyncAnswer ? this.inFlight.has(message.id) : this.inFlight.size > 0)) {
      this.log('queue-send-skipped', message, {
        reason: dependencies ? 'request-in-flight' : 'no-transport',
      })
      return false
    }
    const messages = this.messages()
    const current = messages.find(item => item.id === message.id)
    if (!current || current.runtimeQueued) {
      this.log('queue-send-skipped', message, {
        reason: current ? 'executor-queued' : 'message-missing',
      })
      return false
    }
    const blockingMessages = messages.filter(
      item =>
        item.status === 'sending' &&
        (asyncAnswer
          ? item.id === message.id
          : item.id !== message.id || item.deliveryMode === 'message')
    )
    if (blockingMessages.length > 0) {
      this.log('queue-send-skipped', message, {
        reason: 'message-sending',
        blockingMessageIds: blockingMessages.slice(0, 10).map(item => item.id),
      })
      return false
    }
    // Claim synchronously before transport preparation can yield or notify other views.
    this.cancelCancellationRollback()
    const operation = beginRuntimeConversationOperation(this.address)
    this.inFlight.set(message.id, operation)
    this.update(message.id, {
      status: 'sending',
      error: undefined,
      notice: undefined,
      deliveryMode: 'message',
      awaitingTurnStart: false,
    })
    this.log('queue-send-start', message)
    const before = dependencies.lifecycleStore.getTask(this.address)
    let sendError: string | null = null
    try {
      const result = await sendRuntimeQueuedMessage(this.address, message, dependencies, {
        isCurrent: operation.isCurrent,
        initialGoal: message.initialGoal,
        silentBusyRetry,
        onError: error => {
          sendError = error
        },
      })
      if (!operation.isCurrent()) return false
      this.log('queue-send-result', message, {
        accepted: result.accepted,
        runtimeQueued: result.queued,
        queuePosition: result.queuePosition ?? null,
        busyError: isRuntimeTaskBusyError(sendError),
      })
      if (result.sequenceQueued) {
        this.busyBlocks.delete(message.id)
        if (hasObservedRuntimeSequenceTransfer(this.address, message.id, result.sequenceRevision)) {
          settleRuntimeConversationAcceptedMessage(this.address, message.id)
        } else {
          this.update(message.id, {
            status: 'queued',
            runtimeQueued: true,
            sequenceTransfer: true,
            sequenceTransferRevision: result.sequenceRevision,
          })
          confirmRuntimeSequenceTransfer(this.address, result.sequenceRevision)
        }
      } else if (result.queued) {
        this.busyBlocks.delete(message.id)
        this.log('queue-send-writeback', message, {
          runtimeQueued: true,
          lifecyclePresent: dependencies.lifecycleStore.getTask(this.address) !== null,
        })
        retainRuntimeQueuedMessage(this.address, message, result.queuePosition)
      } else if (result.accepted && result.guidanceTurnId) {
        this.busyBlocks.delete(message.id)
        this.update(message.id, {
          deliveryMode: 'guidance',
          awaitingTurnStart: undefined,
          awaitingGuidanceAcceptance: undefined,
        })
      } else if (result.accepted) {
        this.busyBlocks.delete(message.id)
        if (
          settleOnAcceptance ||
          runtimeConversationMessageHasStartedTurn(this.address, message.id)
        ) {
          settleRuntimeConversationAcceptedMessage(this.address, message.id)
        } else {
          this.update(message.id, { awaitingTurnStart: true })
        }
      } else {
        this.recordFailure(message.id, sendError, before)
      }
      return result.accepted || result.queued
    } catch {
      if (!operation.isCurrent()) return false
      this.busyBlocks.delete(message.id)
      this.log('queue-send-error', message)
      this.update(message.id, { status: 'failed', awaitingTurnStart: undefined, error: '发送失败' })
      return false
    } finally {
      operation.dispose()
      if (this.inFlight.get(message.id) === operation) this.inFlight.delete(message.id)
      this.schedule()
    }
  }

  private useDependencies(dependencies: QueueDependencies): void {
    if (this.dependencies?.lifecycleStore !== dependencies.lifecycleStore) {
      this.unsubscribeLifecycle?.()
      this.unsubscribeLifecycle = dependencies.lifecycleStore.subscribeTask(
        this.address,
        this.schedule
      )
    }
    this.dependencies = dependencies
  }

  private schedule = (): void => {
    const hasWork = this.inFlight.size > 0 || this.messages().length > 0
    if (hasWork) this.releaseSequence ??= retainRuntimeMessageSequence(this.address)
    else {
      this.releaseSequence?.()
      this.releaseSequence = undefined
    }
    if (this.scheduled) return
    // Detached controllers still need a pump to release their subscriptions.
    if (this.bindings.size > 0 && !hasWork && !this.pendingResume) {
      this.lastDispatchDiagnostic = null
      return
    }
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      const startedAt = import.meta.env.VITE_WEWORK_E2E === 'true' ? performance.now() : null
      this.pump()
      if (startedAt !== null) {
        const durationMs = performance.now() - startedAt
        if (durationMs >= 16) {
          this.log('queue-slow-pump', null, { durationMs, startedAt })
        }
      }
    })
  }

  private pump(): void {
    if (!this.dependencies) return
    this.clearInvalidatedRequest()
    const lifecycle = this.dependencies?.lifecycleStore.getTask(this.address) ?? null
    this.reconcileMessageStarts(lifecycle)
    this.resumeAfterManualTurn(lifecycle)
    if (this.disposeIfUnused()) return
    const messages = this.messages()
    if (getRuntimeConversationQueuePaused(this.address)) {
      this.observeDispatch('paused', lifecycle)
      return
    }
    // An async answer addresses a question in the current turn and can release it.
    const answer = messages.find(
      message =>
        message.requestUserInputResponse?.delivery === 'async' &&
        message.status === 'queued' &&
        !message.runtimeQueued &&
        consumeRuntimeTaskLifecycleBlock(this.busyBlocks, message.id, lifecycle)
    )
    if (answer && lifecycle?.continuable) {
      void this.send(answer, true)
      return
    }
    if (this.inFlight.size > 0) {
      this.observeDispatch('request-in-flight', lifecycle)
      return
    }
    if (messages.some(message => message.status === 'sending')) {
      this.observeDispatch('message-sending', lifecycle)
      return
    }
    const next = messages.find(message => message.status === 'queued' && !message.runtimeQueued)
    if (!next || !consumeRuntimeTaskLifecycleBlock(this.busyBlocks, next.id, lifecycle)) {
      this.observeDispatch(next ? 'busy-retry-blocked' : 'no-local-queued-message', lifecycle)
      return
    }
    const canStartGoal = Boolean(next.initialGoal) && !lifecycle?.derived.isTurnActive
    const appendWhileBusy =
      lifecycle?.derived.isBusy &&
      !next.startNewSession &&
      !next.requestUserInputResponse &&
      hasPendingRuntimeMessageSequence(this.address)
    if (
      !lifecycle?.continuable ||
      (lifecycle.derived.isBusy && !canStartGoal && !appendWhileBusy)
    ) {
      this.observeDispatch(lifecycle?.continuable ? 'task-busy' : 'not-continuable', lifecycle)
      return
    }
    this.observeDispatch('ready', lifecycle)
    void this.send(next, false, appendWhileBusy)
  }

  private reconcileMessageStarts(lifecycle: RuntimeTaskLifecycleSnapshot | null): void {
    const rejected = runtimeStartupFailure(lifecycle?.task)
    const messages = this.messages()
    let remaining: RuntimePaneQueuedMessage[] | undefined
    for (const [index, message] of messages.entries()) {
      // Never write a retry label to history or resubmit it as a failed prompt.
      if (message.handoffRetry) {
        if (isPendingHandoffRetry(this.address, message, lifecycle)) remaining?.push(message)
        else remaining ??= messages.slice(0, index)
        continue
      }
      const awaiting =
        message.status === 'sending' &&
        message.deliveryMode === 'message' &&
        message.awaitingTurnStart
      if (!message.runtimeQueued && !awaiting) {
        remaining?.push(message)
        continue
      }
      const transferred =
        message.sequenceTransfer &&
        hasObservedRuntimeSequenceTransfer(
          this.address,
          message.id,
          message.sequenceTransferRevision
        )
      if (transferred || runtimeConversationMessageHasStartedTurn(this.address, message.id)) {
        remaining ??= messages.slice(0, index)
        if (message.runtimeQueued && !message.sequenceTransfer) {
          appendAcceptedRuntimeConversationMessage(
            this.address,
            createRuntimeQueuedUserMessage(message),
            lifecycle?.turn.id ?? null,
            new Set(message.runtimeTurnIdsBeforeStart ?? [])
          )
        }
        continue
      }
      // A terminal task or previous turn alone cannot identify a rejected follow-up.
      if (!message.sequenceTransfer && rejected?.clientUserMessageId === message.id) {
        remaining ??= messages.slice(0, index)
        if (awaiting)
          removeRuntimeConversationTurn(this.address, { clientUserMessageId: message.id })
        remaining.push({
          ...message,
          status: 'failed',
          runtimeQueued: false,
          runtimeQueuePosition: undefined,
          runtimeTurnIdsBeforeStart: undefined,
          awaitingTurnStart: undefined,
          deliveryMode: undefined,
          notice: undefined,
          error: i18n.t(
            rejected.code === 'permission_denied'
              ? 'workbench.queue_permission_denied'
              : 'workbench.queue_start_failed'
          ),
        })
      } else remaining?.push(message)
    }
    if (remaining) cacheRuntimeConversationQueuedMessages(this.address, remaining)
  }

  private resumeAfterManualTurn(lifecycle: RuntimeTaskLifecycleSnapshot | null): void {
    const pending = this.pendingResume
    if (!pending) return
    if (!pending.operation.isCurrent()) {
      pending.operation.dispose()
      this.pendingResume = null
      return
    }
    if (!lifecycle) return
    if (!pending.observedManualTurn) {
      const previous = pending.previousLifecycle?.turn
      if (
        previous &&
        previous.id === lifecycle.turn.id &&
        previous.phase === lifecycle.turn.phase &&
        previous.outcome === lifecycle.turn.outcome &&
        pending.previousLifecycle?.sendCancelled === lifecycle.sendCancelled
      ) {
        return
      }
      pending.observedManualTurn = true
    }
    if (
      lifecycle.turn.phase === 'streaming' ||
      (lifecycle.turn.outcome === null && !lifecycle.sendCancelled)
    ) {
      return
    }
    pending.operation.dispose()
    this.pendingResume = null
    cacheRuntimeConversationQueuePaused(this.address, false)
  }

  private recordFailure(
    id: string,
    error: string | null,
    before: RuntimeTaskLifecycleSnapshot | null
  ): void {
    const busy = isRuntimeTaskBusyError(error)
    const after = this.dependencies?.lifecycleStore.getTask(this.address) ?? null
    if (busy && !runtimeTaskLifecycleTransitionChanged(before, after)) {
      this.busyBlocks.set(id, before)
    } else {
      this.busyBlocks.delete(id)
    }
    this.update(id, {
      status: busy ? 'queued' : 'failed',
      awaitingTurnStart: undefined,
      error: busy ? undefined : '发送失败',
    })
  }

  private messages(): RuntimePaneQueuedMessage[] {
    return getRuntimeConversationQueuedMessages(this.address)
  }

  private update(id: string, update: Partial<RuntimePaneQueuedMessage>): void {
    cacheRuntimeConversationQueuedMessages(
      this.address,
      this.messages().map(message => (message.id === id ? { ...message, ...update } : message))
    )
  }

  private disposeIfUnused(): boolean {
    if (this.bindings.size > 0 || this.inFlight.size > 0 || this.messages().length > 0) return false
    this.dispose()
    return true
  }

  dispose(): void {
    const hadSubscriptions = Boolean(
      this.dependencies || this.unsubscribeConversation || this.unsubscribeLifecycle
    )
    this.unsubscribeConversation?.()
    this.unsubscribeLifecycle?.()
    this.releaseSequence?.()
    this.releaseSequence = undefined
    this.unsubscribeConversation = null
    this.unsubscribeLifecycle = null
    this.dependencies = null
    this.bindings.clear()
    for (const operation of this.inFlight.values()) operation.dispose()
    this.inFlight.clear()
    this.cancelResumeAfterTurn()
    this.busyBlocks.clear()
    this.lastDispatchDiagnostic = null
    if (hadSubscriptions) this.log('queue-controller-disposed', null)
  }

  private clearInvalidatedRequest(): void {
    for (const [id, operation] of this.inFlight) {
      if (operation.isCurrent()) continue
      operation.dispose()
      this.inFlight.delete(id)
      this.busyBlocks.clear()
    }
  }

  private cancelCancellationRollback(): void {
    this.pauseRevision += 1
    this.cancellationOperation?.dispose()
    this.cancellationOperation = null
  }

  private observeDispatch(reason: string, lifecycle: RuntimeTaskLifecycleSnapshot | null): void {
    const snapshot = getRuntimeConversationQueueDiagnosticSnapshotByKey(
      runtimeConversationKey(this.address)
    )
    const details = {
      reason,
      bindingCount: this.bindings.size,
      inFlight: this.inFlight.size > 0,
      pendingResume: this.pendingResume !== null,
      lifecyclePresent: lifecycle !== null,
      executionPhase: lifecycle?.execution.phase ?? null,
      turnPhase: lifecycle?.turn.phase ?? null,
      turnId: lifecycle?.turn.id ?? null,
      turnOutcome: lifecycle?.turn.outcome ?? null,
      ...snapshot,
    }
    const signature = JSON.stringify(details)
    if (signature === this.lastDispatchDiagnostic) return
    this.lastDispatchDiagnostic = signature
    this.log('queue-dispatch-state', null, details, snapshot)
  }

  private log(
    stage: string,
    message: RuntimePaneQueuedMessage | null,
    details: Record<string, unknown> = {},
    snapshot?: ReturnType<typeof getRuntimeConversationQueueDiagnosticSnapshotByKey>
  ): void {
    logRuntimeQueueStage(
      this.address,
      stage,
      {
        owner: 'task-queue',
        messageId: message?.id ?? null,
        bindingCount: this.bindings.size,
        inFlight: this.inFlight.size > 0,
        pendingResume: this.pendingResume !== null,
        lifecycleSubscribed: this.unsubscribeLifecycle !== null,
        conversationSubscribed: this.unsubscribeConversation !== null,
        ...details,
      },
      snapshot
    )
  }
}
