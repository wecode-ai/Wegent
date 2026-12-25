import type { ComposerFollowUpBehavior } from '../../../packages/collaboration/src/composer/composerInputTypes'
import type { RuntimePaneQueuedMessage } from '../../../packages/chat-core/src/conversation-queue'
import {
  RuntimeConversationQueue,
  isRuntimeQueueBusyError,
  type RuntimeConversationQueuePort,
} from '../../../packages/collaboration/src/execution/runtimeConversationQueue'
import type { RuntimeApi } from '@/services/runtimeApi'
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
import { runtimeTaskKey, type RuntimeTaskLifecycleProjection } from './runtimeTaskLifecycle'

type Mode = 'queue' | 'guide' | 'interrupt'

function busyRejection(mode: Mode, error: string | null) {
  return mode === 'queue' && isRuntimeQueueBusyError(error, '当前任务正在运行')
}

// The shared queue retains only Error.message. Keep the busy sentinel intact for its retry policy.
function deliveryError(mode: Mode, reason: string, code?: string | null) {
  if (!code || busyRejection(mode, reason)) return new Error(reason)
  const operation = mode === 'queue' ? 'send' : mode
  return new Error(`${reason}\n${operation} · ${code}`)
}

export class FollowUpRegistry extends Map<string, FollowUpQueue> {
  active = true
}
export interface FollowUpHost {
  api: Pick<RuntimeApi, 'sendMessage' | 'guideTask'>
  lifecycle: RuntimeTaskLifecycleProjection
  publish: () => void
  dispatch: (address: RuntimeTaskAddress, action: ChatAction) => void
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
  readonly subscribe = this.pending.subscribe
  readonly getSnapshot = this.pending.getSnapshot
  private revision = 0
  private editing?: string
  private busy = true
  private task?: RuntimeTaskSummary
  private inFlight = false
  private readonly key: string
  constructor(
    private readonly host: FollowUpHost,
    private readonly registry: FollowUpRegistry,
    private readonly address: RuntimeTaskAddress
  ) {
    this.key = runtimeTaskKey(address)
    this.pending.subscribe(() => {
      if (this.pending.size) this.registry.set(this.key, this)
      else this.registry.delete(this.key)
    })
  }

  observe(running: boolean, task?: RuntimeTaskSummary) {
    this.task = task
    if (this.busy !== running) this.revision++
    this.busy = running
    this.pump()
  }

  private pump() {
    if (
      !this.registry.active ||
      this.registry.get(this.key) !== this ||
      this.editing ||
      this.inFlight
    )
      return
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
    this.pending.enqueue(message)
    this.pump()
  }
  cancel(id: string) {
    this.pending.cancel(id)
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
    if (content !== undefined) this.pending.revise(id, content)
    this.pump()
  }
  async expedite(id: string, mode: Mode) {
    if (!this.registry.active || this.registry.get(this.key) !== this) return
    if (this.inFlight || this.editing) throw new Error('请等待当前操作完成')
    if (mode !== 'queue' && !this.busy) throw new Error('当前回复已结束')
    if (mode === 'queue' && this.busy) {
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
      guide: message => this.deliver(message, 'guide'),
      send: message => this.deliver(message, mode),
    }
  }

  async direct(message: RuntimePaneQueuedMessage, mode: Mode) {
    try {
      return await this.deliver(message, mode)
    } finally {
      this.pump()
    }
  }

  private async deliver(message: RuntimePaneQueuedMessage, mode: Mode) {
    if (!this.registry.active) throw new Error('会话已切换')
    if (this.inFlight) throw new Error('正在发送，请稍后重试')
    const delivery =
      mode === 'guide' && !this.host.lifecycle.canGuideTurn(this.key, this.busy, this.task)
        ? 'queue'
        : mode
    this.inFlight = true
    try {
      await this.send(message, delivery)
      return { sent: true, guided: delivery === 'guide' }
    } catch (cause) {
      if (cause instanceof Error && 'status' in cause && typeof cause.status === 'number')
        throw deliveryError(delivery, cause.message, `HTTP ${cause.status}`)
      throw cause
    } finally {
      this.inFlight = false
    }
  }

  private async send(message: RuntimePaneQueuedMessage, mode: Mode) {
    const { api, lifecycle, publish, dispatch } = this.host
    const address = this.address
    const attachmentIds = message.attachments?.map(file => file.id) ?? []
    const files = isPhoneLocalDeviceId(address.deviceId)
      ? { attachmentIds, localAttachments: message.attachments }
      : { attachmentIds }
    const correction = message.guidanceCorrection
    let turnId: string | undefined
    if (mode === 'guide') {
      const subtaskId = lifecycle.activeSubtaskId(address)
      const revision = this.revision
      const result = await api.guideTask(address, message.content, message.id, files)
      if (result.accepted === false || result.success === false)
        throw deliveryError(mode, result.error || '引导未被执行器接受', result.code)
      if (!this.busy || revision !== this.revision || lifecycle.isOtherTurn(address, subtaskId))
        return
      // Live events use the request subtask ID. The receipt identifies the native Codex turn.
      turnId = lifecycle.activeSubtaskId(address) ?? result.turnId ?? result.turn_id ?? undefined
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
        if (!result.accepted)
          throw deliveryError(mode, result.error || '发送未被执行器接受', result.code)
        if (this.revision === revision) this.revision++
      } catch (cause) {
        // A busy rejection confirms that another turn owns the task. Its terminal
        // event must still transition the lifecycle to idle and release this item.
        if (cause instanceof Error && busyRejection(mode, cause.message)) throw cause
        if (this.revision === revision) this.busy = previous
        if (lifecycle.sendRejected(transition) && transition.previousRunning !== true) publish()
        throw cause
      }
    }
    if (!this.registry.active) return
    dispatch(address, {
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
  }
}
