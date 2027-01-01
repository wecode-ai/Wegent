import { isCloudModelType } from '../../../packages/chat-core/src/local-runtime-model'
import type { ComposerFollowUpBehavior } from '../../../packages/collaboration/src/composer/composerInputTypes'
import type { RuntimePaneQueuedMessage } from '../../../packages/chat-core/src/conversation-queue'
import {
  RuntimeConversationQueue,
  isRuntimeQueueBusyError,
  type RuntimeConversationQueuePort,
} from '../../../packages/collaboration/src/execution/runtimeConversationQueue'
import type { RuntimeApi } from '@/services/runtimeApi'
import { isReceiptDisconnect } from '../services/mobileAbort'
import type {
  Attachment,
  ChatMessage,
  ModelSelectionConfig,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
} from '@/types/runtime'
import type { ChatAction } from '@/domain/chatReducer'
import { attachmentFallbackMessage } from './runtimeUserMessage'
import { isPhoneLocalDeviceId } from './phoneDeviceId'
import {
  runtimeTaskKey,
  runtimeTranscriptKey,
  type RuntimeTaskLifecycleProjection,
} from './runtimeTaskLifecycle'

type Mode = 'queue' | 'guide' | 'interrupt'

const accountChanged = '云端账号已变化，请切回原账号后重试'

interface QueuedAttempt {
  content: string
  version: number
  mode: Mode
  target?: string
  recover?: () => boolean
}

function busyRejection(mode: Mode, error: string | null) {
  return mode === 'queue' && isRuntimeQueueBusyError(error, '当前任务正在运行')
}

// The shared queue retains only Error.message. Keep the busy sentinel intact for its retry policy.
function deliveryError(mode: Mode, reason: string, code?: string | null) {
  if (!code || busyRejection(mode, reason)) return new Error(reason)
  const operation = mode === 'queue' ? 'send' : mode
  return new Error(`${reason}\n${operation} · ${code}`)
}

interface ExecutionQueues {
  grants: Map<string, FollowUpQueue>
  queued: Set<string>
}

export class FollowUpRegistry {
  active = true
  backendIdentity: string | null = null
  // Terminal events carry only the execution ID. Keep each grant's queue private.
  private readonly devices = new Map<string, Map<string, ExecutionQueues>>()

  get(address: RuntimeTaskAddress) {
    return this.devices
      .get(address.deviceId)
      ?.get(address.taskId)
      ?.grants.get(runtimeTranscriptKey(address))
  }

  hasQueued({ deviceId, taskId }: RuntimeTaskAddress) {
    return Boolean(this.devices.get(deviceId)?.get(taskId)?.queued.size)
  }

  update(address: RuntimeTaskAddress, queue: FollowUpQueue, pending: boolean) {
    const { deviceId, taskId } = address
    const key = queue.grantKey
    let tasks = this.devices.get(deviceId)
    let queues = tasks?.get(taskId)
    if (pending) {
      if (!tasks) {
        tasks = new Map()
        this.devices.set(deviceId, tasks)
      }
      if (!queues) {
        queues = { grants: new Map(), queued: new Set() }
        tasks.set(taskId, queues)
      }
      queues.grants.set(key, queue)
      this.refreshQueued(address, queue)
    } else if (tasks && queues?.grants.get(key) === queue) {
      queues.grants.delete(key)
      queues.queued.delete(key)
      if (!queues.grants.size) tasks.delete(taskId)
      if (!tasks.size) this.devices.delete(deviceId)
    }
  }

  refreshQueued({ deviceId, taskId }: RuntimeTaskAddress, queue: FollowUpQueue) {
    const queues = this.devices.get(deviceId)?.get(taskId)
    if (!queues || queues.grants.get(queue.grantKey) !== queue) return
    if (queue.hasQueuedMessage) queues.queued.add(queue.grantKey)
    else queues.queued.delete(queue.grantKey)
  }

  revoke(target: RuntimeTaskAddress | ReadonlySet<string>) {
    if ('taskId' in target) {
      this.get(target)?.suspend()
      return
    }
    for (const device of target) {
      const tasks = this.devices.get(device)
      if (!tasks) continue
      for (const queues of tasks.values())
        for (const queue of queues.grants.values()) queue.suspend()
    }
  }

  onIdle(address: RuntimeTaskAddress, lifecycle: RuntimeTaskLifecycleProjection) {
    const queues = this.devices.get(address.deviceId)?.get(address.taskId)
    if (!queues) return
    const key = runtimeTaskKey(address)
    // The first ready queue starts the next turn synchronously.
    for (const queue of queues.grants.values()) queue.observe(lifecycle.isRunning(key))
  }
}

type Receipt =
  | ChatAction
  | {
      type: 'confirm-delivery'
      id: string
      guidance: boolean
      subtaskId?: string
      attachments?: Attachment[]
    }
export type CaptureReceipt = (address: RuntimeTaskAddress) => (action: Receipt) => boolean
export interface FollowUpHost {
  api: Pick<RuntimeApi, 'sendMessage' | 'guideTask'>
  lifecycle: RuntimeTaskLifecycleProjection
  publish: () => void
  confirmIdle?: (address: RuntimeTaskAddress) => Promise<boolean>
  captureReceipt: CaptureReceipt
}
export interface MobileFollowUp {
  behavior?: ComposerFollowUpBehavior
  canGuide: boolean
  queue?: Pick<
    FollowUpQueue,
    'subscribe' | 'getSnapshot' | 'startEdit' | 'finishEdit' | 'cancel' | 'expedite'
  >
  submit: (mode: Mode, message: string, attachments: Attachment[]) => Promise<string>
  correct?: (target: ChatMessage, content: string, append: boolean) => Promise<void>
}

export function pendingMessage(
  id: string,
  content: string,
  attachments: Attachment[],
  selection: ModelSelectionConfig | null
): RuntimePaneQueuedMessage {
  return {
    id,
    createdAt: new Date().toISOString(),
    status: 'queued',
    content,
    attachments,
    modelId: selection?.modelName,
    modelType: selection?.modelType,
    modelOptions: selection?.options,
  }
}

// Only non-empty queues are retained after leaving a conversation.
export class FollowUpQueue {
  private readonly pending = new RuntimeConversationQueue<number>()
  private readonly cloudOwners = new Map<string, string>()
  private readonly attempts = new Map<string, QueuedAttempt>()
  private readonly listeners = new Set<() => void>()
  private batching = false
  private checkedOwner?: string | null
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  readonly getSnapshot = this.pending.getSnapshot
  get hasQueuedMessage() {
    return !this.suspended && this.pending.hasQueuedMessage
  }
  private revision = 0
  private editing?: string
  private busy = true
  private task?: RuntimeTaskSummary
  private inFlight = false
  private suspended = false
  private readonly key: string
  private grant?: string
  get grantKey() {
    return (this.grant ??= runtimeTranscriptKey(this.address))
  }
  constructor(
    private readonly host: FollowUpHost,
    private readonly registry: FollowUpRegistry,
    private readonly address: RuntimeTaskAddress
  ) {
    this.key = runtimeTaskKey(address)
    this.pending.subscribe(() => {
      if (this.batching) return
      this.publish()
    })
  }

  private publish() {
    this.registry.update(this.address, this, this.pending.size > 0)
    this.listeners.forEach(listener => listener())
  }

  private setSuspended(suspended: boolean) {
    if (this.suspended === suspended) return
    this.suspended = suspended
    this.registry.refreshQueued(this.address, this)
  }

  suspend() {
    this.setSuspended(true)
  }

  observe(running: boolean, task?: RuntimeTaskSummary, historyLoaded = false) {
    if (historyLoaded) this.setSuspended(false)
    this.task = task
    if (this.busy !== running) this.revision++
    this.busy = running
    this.pump()
  }

  private belongsToOtherAccount(id: string) {
    const owner = this.cloudOwners.get(id)
    return owner !== undefined && owner !== this.registry.backendIdentity
  }

  private reconcileOwner() {
    if (this.checkedOwner === this.registry.backendIdentity) return
    const rows = this.pending.getSnapshot()
    if (rows.some(row => row.status === 'sending')) return
    this.checkedOwner = this.registry.backendIdentity
    const expired = (row: RuntimePaneQueuedMessage) =>
      row.status === 'queued' && this.belongsToOtherAccount(row.id)
    const first = rows.findIndex(expired)
    if (first < 0) return
    // Reinsert the affected suffix in order and publish a single snapshot.
    this.batching = true
    try {
      for (let i = first; i < rows.length; i++) {
        const row = rows[i]!
        this.pending.take(row.id)
        this.pending.enqueue(
          expired(row) ? { ...row, status: 'failed', error: accountChanged } : row
        )
      }
    } finally {
      this.batching = false
    }
    this.publish()
  }

  private pump() {
    if (
      !this.registry.active ||
      this.suspended ||
      this.registry.get(this.address) !== this ||
      this.editing ||
      this.inFlight
    )
      return
    if (!this.busy && this.cloudOwners.size) this.reconcileOwner()
    const previous = this.revision
    void this.pending.pump(this.port('queue'), this.busy).then(() => {
      if (this.revision !== previous) this.pump()
    })
  }

  async submit(mode: Mode, message: RuntimePaneQueuedMessage) {
    if (mode === 'queue') {
      this.enqueue(message)
      return '已加入队列'
    }
    const result = await this.direct(message, mode)
    if (mode === 'interrupt') return '已打断并发送'
    return result.guided ? '已发送引导' : '已发送'
  }

  private enqueue(message: RuntimePaneQueuedMessage) {
    if (isPhoneLocalDeviceId(this.address.deviceId) && isCloudModelType(message.modelType)) {
      const owner = this.registry.backendIdentity
      if (!owner) throw new Error('请先登录 Wegent 以使用该模型')
      if (!this.cloudOwners.size) this.checkedOwner = owner
      else if (this.checkedOwner !== owner) this.checkedOwner = undefined
      if (!this.cloudOwners.has(message.id)) this.cloudOwners.set(message.id, owner)
    }
    this.pending.enqueue(message)
    this.pump()
  }
  cancel(id: string) {
    if (this.pending.take(id)) {
      this.attempts.delete(id)
      this.cloudOwners.delete(id)
    }
    this.pump()
  }
  startEdit(id: string, index: number) {
    const item = this.getSnapshot()[index]
    if (this.editing || item?.id !== id || item.status === 'sending') return false
    this.editing = id
    return true
  }
  finishEdit(id: string, content?: string) {
    if (this.editing !== id) return
    this.editing = undefined
    if (content !== undefined) {
      if (this.belongsToOtherAccount(id)) this.checkedOwner = undefined
      this.pending.revise(id, content)
    }
    this.pump()
  }
  async expedite(id: string, mode: Mode) {
    if (!this.registry.active || this.registry.get(this.address) !== this) return
    if (this.inFlight || this.editing) throw new Error('请等待当前操作完成')
    if (mode !== 'queue' && !this.busy) throw new Error('当前回复已结束')
    if (mode === 'queue' && this.busy) {
      if (this.belongsToOtherAccount(id)) this.checkedOwner = undefined
      this.pending.revise(id)
      return
    }
    await this.pending.send(id, this.port(mode))
    this.pump()
  }

  private port(mode: Mode): RuntimeConversationQueuePort<number> {
    return {
      lifecycle: () => this.revision,
      lifecycleChanged: previous => previous !== this.revision,
      isBusyError: error => busyRejection(mode, error),
      sendFailedText: '消息发送失败',
      guidanceFailedText: '引导失败',
      guide: message => this.deliver(message, 'guide', true),
      send: message => this.deliver(message, mode, true),
    }
  }

  private async sendQueued(message: RuntimePaneQueuedMessage, mode: Mode) {
    // Keep the draft's place. A retry can recover an earlier delivery, but
    // editing or targeting another active turn creates a distinct request.
    const { id, content } = message
    if (this.belongsToOtherAccount(id)) throw new Error(accountChanged)
    const prior = this.attempts.get(id)
    const target = mode === 'queue' ? undefined : this.host.lifecycle.activeSubtaskId(this.address)
    const retargeted =
      prior?.recover && mode !== 'queue' && (prior.mode !== mode || prior.target !== target)
    const changed = prior && (prior.content !== content || retargeted)
    if (!changed && prior?.recover?.()) {
      this.revision++
    } else {
      const version = (prior?.version ?? 0) + (changed ? 1 : 0)
      const attempt = { content, version, mode, target }
      const outgoing = version ? { ...message, id: `${id}-v${version}` } : message
      this.attempts.set(id, attempt)
      await this.send(outgoing, mode, attempt)
    }
    this.attempts.delete(id)
    this.cloudOwners.delete(id)
  }

  async direct(message: RuntimePaneQueuedMessage, mode: Mode) {
    try {
      return await this.deliver(message, mode)
    } finally {
      this.pump()
    }
  }

  private async deliver(message: RuntimePaneQueuedMessage, mode: Mode, queued = false) {
    if (!this.registry.active) throw new Error('会话已切换')
    if (this.suspended) throw new Error('请先重新加载会话')
    if (this.inFlight) throw new Error('正在发送，请稍后重试')
    const delivery =
      mode === 'guide' && !this.host.lifecycle.canGuideTurn(this.key, this.busy, this.task)
        ? 'queue'
        : mode
    this.inFlight = true
    try {
      if (queued) await this.sendQueued(message, delivery)
      else await this.send(message, delivery)
      return { sent: true, guided: delivery === 'guide' }
    } catch (cause) {
      if (cause instanceof Error && 'status' in cause && typeof cause.status === 'number')
        throw deliveryError(delivery, cause.message, `HTTP ${cause.status}`)
      throw cause
    } finally {
      this.inFlight = false
    }
  }

  private async send(message: RuntimePaneQueuedMessage, mode: Mode, attempt?: QueuedAttempt) {
    const { api, lifecycle, publish, captureReceipt } = this.host
    const address = this.address
    const applyReceipt = captureReceipt(address)
    const confirmed = (subtaskId?: string) =>
      this.registry.active &&
      !this.suspended &&
      applyReceipt({
        type: 'confirm-delivery',
        id: message.id,
        guidance: mode === 'guide',
        subtaskId,
        attachments: message.attachments,
      })
    const attachmentIds = message.attachments?.map(file => file.id) ?? []
    const files = isPhoneLocalDeviceId(address.deviceId)
      ? { attachmentIds, localAttachments: message.attachments }
      : { attachmentIds }
    const correction = message.guidanceCorrection
    let turnId: string | undefined
    const acknowledge = () =>
      applyReceipt({
        type: 'follow-up',
        correction: Boolean(correction),
        message: {
          id: correction?.clientGuidanceId ?? message.id,
          role: 'user',
          status: mode === 'guide' ? 'pending' : 'completed',
          ...(turnId && { turnId, subtaskId: turnId, taskId: address.taskId }),
          content: correction?.content ?? message.content,
          attachments: message.attachments,
          runtimeGuidance: mode === 'guide' || Boolean(correction),
          createdAt: Date.now(),
        },
      })
    if (mode === 'guide') {
      const subtaskId = lifecycle.activeSubtaskId(address)
      const revision = this.revision
      let result
      try {
        result = await api.guideTask(address, message.content, message.id, files)
      } catch (cause) {
        if (!isReceiptDisconnect(cause)) throw cause
        const target = subtaskId ?? lifecycle.activeSubtaskId(address)
        if (!confirmed(target)) {
          if (attempt) {
            attempt.target = target
            attempt.recover = () => confirmed(target)
          }
          throw cause
        }
        return
      }
      if (result.accepted === false || result.success === false) {
        if (result.code === 'no_active_turn')
          await this.host.confirmIdle?.(address).catch(() => false)
        throw deliveryError(mode, result.error || '引导未被执行器接受', result.code)
      }
      const native = result.turnId ?? result.turn_id
      const active = lifecycle.activeSubtaskId(address)
      // The executor can correct a stale target. Only an observed start
      // matching the receipt confirms that the request moved to this turn.
      const target = active && native === active ? active : subtaskId
      if (!this.busy || revision !== this.revision || lifecycle.isOtherTurn(address, target)) {
        // A late receipt can enrich an applied steer, never open a pending turn.
        if (attachmentIds.length) confirmed(target)
        return
      }
      // Live events use the request subtask ID. The receipt identifies the native Codex turn.
      turnId = active ?? native
    } else {
      if (!message.modelId) throw new Error('请选择可用模型')
      const selection = {
        modelName: message.modelId,
        modelType: message.modelType,
        options: message.modelOptions ?? {},
      }
      const previous = this.busy
      this.busy = true
      const revision = this.revision
      const transition = lifecycle.sendRequested(address)
      if (transition.previousRunning !== true) publish()
      try {
        // Send and interrupt require text. Guidance and the editable draft allow files alone.
        const content =
          !message.content && attachmentIds.length
            ? attachmentFallbackMessage(message.attachments)
            : message.content
        const result = await api.sendMessage(address, content, message.id, selection, {
          ...files,
          ...(mode === 'interrupt' ? { interrupt: true } : {}),
          ...(correction ? { guidanceCorrection: correction } : {}),
        })
        if (!result?.accepted)
          throw deliveryError(mode, result?.error || '发送未被执行器接受', result?.code)
      } catch (cause) {
        // A busy rejection confirms that another turn owns the task. Its terminal
        // event must still transition the lifecycle to idle and release this item.
        if (cause instanceof Error && busyRejection(mode, cause.message)) throw cause
        const disconnected = isReceiptDisconnect(cause)
        if (!disconnected || !confirmed()) {
          if (attempt && disconnected) attempt.recover = () => confirmed() && acknowledge()
          if (lifecycle.sendRejected(transition)) {
            if (this.revision === revision) this.busy = previous
            if (transition.previousRunning !== true) publish()
          }
          throw cause
        }
      } finally {
        lifecycle.finishSend(transition)
      }
      if (this.revision === revision) this.revision++
    }
    if (this.registry.active) acknowledge()
  }
}
