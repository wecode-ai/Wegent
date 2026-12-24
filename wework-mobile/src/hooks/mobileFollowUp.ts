import { editableGuidance } from '@/domain/editableGuidance'
import * as Crypto from 'expo-crypto'
import { useLayoutEffect, useMemo, type RefObject } from 'react'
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
import { runtimeTaskKey, type RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'

type Mode = 'queue' | 'guide' | 'interrupt'

function busyRejection(mode: Mode, error: string | null) {
  return mode === 'queue' && isRuntimeQueueBusyError(error, '当前任务正在运行')
}

class Registry extends Map<string, FollowUpQueue> {
  active = true
}
function useRegistry(api: RuntimeApi, scope: string | null | undefined) {
  const registry = useMemo(() => new Registry(), [api, scope])
  useLayoutEffect(() => {
    registry.active = true
    return () => {
      registry.active = false
    }
  }, [registry])
  return registry
}
interface Host {
  api: RuntimeApi
  lifecycle: RuntimeTaskLifecycleProjection
  publish: () => void
  dispatch: (address: RuntimeTaskAddress, action: ChatAction) => void
}
interface Options extends Host {
  address: RuntimeTaskAddress | null
  current: RefObject<RuntimeTaskAddress | null>
  task?: RuntimeTaskSummary
  selection: ModelSelectionConfig | null
  preference: 'queue' | 'guide'
  running: boolean
  backendIdentity: string | null
  ownsLocal: (device: string) => boolean
  localScope?: string
  readMessages: (address: RuntimeTaskAddress) => ChatMessage[]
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

function pendingMessage(
  content: string,
  attachments: Attachment[],
  selection: ModelSelectionConfig | null
): RuntimePaneQueuedMessage {
  return {
    id: Crypto.randomUUID(),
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
  private inFlight = false
  private readonly key: string
  constructor(
    private readonly host: Host,
    private readonly registry: Registry,
    private readonly address: RuntimeTaskAddress
  ) {
    this.key = runtimeTaskKey(address)
    this.pending.subscribe(() => {
      if (this.getSnapshot().length) this.registry.set(this.key, this)
      else this.registry.delete(this.key)
    })
  }

  observe(running: boolean) {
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

  enqueue(message: RuntimePaneQueuedMessage) {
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
      const item = this.getSnapshot().find(item => item.id === id)
      if (item) this.pending.revise(id, item.content)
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
      await this.deliver(message, mode)
    } finally {
      this.pump()
    }
  }

  private async deliver(message: RuntimePaneQueuedMessage, mode: Mode) {
    if (!this.registry.active) throw new Error('会话已切换')
    if (this.inFlight) throw new Error('正在发送，请稍后重试')
    this.inFlight = true
    try {
      await this.send(message, mode)
      return { sent: true, guided: mode === 'guide' }
    } finally {
      this.inFlight = false
    }
  }

  private async send(message: RuntimePaneQueuedMessage, mode: Mode) {
    const { api, lifecycle, publish, dispatch } = this.host
    const address = this.address
    const attachmentIds = message.attachments?.map(file => file.id) ?? []
    const correction = message.guidanceCorrection
    if (mode === 'guide') {
      const result = await api.guideTask(address, message.content, message.id, attachmentIds)
      if (result.accepted === false || result.success === false)
        throw new Error(result.error || '引导未被执行器接受')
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
      publish()
      try {
        const result = await api.sendMessage(address, message.content, message.id, selection, {
          attachmentIds,
          ...(mode === 'interrupt' ? { interrupt: true } : {}),
          ...(correction ? { guidanceCorrection: correction } : {}),
        })
        if (!result.accepted) throw new Error(result.error || '发送未被执行器接受')
        if (this.revision === revision) this.revision++
      } catch (cause) {
        // A busy rejection confirms that another turn owns the task. Its terminal
        // event must still transition the lifecycle to idle and release this item.
        if (cause instanceof Error && busyRejection(mode, cause.message)) throw cause
        if (this.revision === revision) this.busy = previous
        if (lifecycle.sendRejected(transition)) publish()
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
        status: 'completed',
        content: correction?.content ?? message.content,
        attachments: message.attachments,
        runtimeGuidance: mode === 'guide' || Boolean(correction),
        createdAt: Date.now(),
      },
    })
  }
}

export function useMobileFollowUp(options: Options) {
  const {
    api,
    lifecycle,
    publish,
    dispatch,
    address,
    task,
    selection,
    running,
    current,
    readMessages,
  } = options
  const local = useRegistry(api, options.localScope)
  const remote = useRegistry(api, options.backendIdentity)
  const registry = address && options.ownsLocal(address.deviceId) ? local : remote
  const key = address && runtimeTaskKey(address)
  const queue = useMemo(
    () =>
      address && key
        ? (registry.get(key) ??
          new FollowUpQueue({ api, lifecycle, publish, dispatch }, registry, address))
        : null,
    [registry, key, api, lifecycle, publish, dispatch]
  )
  useLayoutEffect(() => {
    queue?.observe(running)
  }, [queue, running])
  const onIdle = useMemo(
    () => (target: RuntimeTaskAddress) => {
      const id = runtimeTaskKey(target)
      const pending = local.get(id) ?? remote.get(id)
      pending?.observe(false)
    },
    [local, remote]
  )
  if (!address || !queue) return { onIdle }
  const canGuide = (task?.runtime ?? address.runtime) === 'codex'
  const persistent =
    canGuide &&
    (task?.executionState?.phase === 'starting' || task?.executionState?.phase === 'running') &&
    task.modelSelection?.options?.reasoning === 'persistent'
  const checkCurrent = () => {
    if (!registry.active || !current.current || runtimeTaskKey(current.current) !== key)
      throw new Error('会话已切换')
  }
  const followUp: MobileFollowUp = {
    queue,
    canGuide,
    behavior: persistent ? 'send-only' : options.preference,
    async submit(mode, content, attachments) {
      checkCurrent()
      if (mode === 'guide' && !canGuide) throw new Error('当前执行器不支持引导')
      if (mode !== 'guide' && !selection) throw new Error('请选择可用模型')
      const message = pendingMessage(content, attachments, selection)
      if (mode === 'queue') {
        queue.enqueue(message)
        return '已加入队列'
      }
      await queue.direct(message, mode)
      return mode === 'guide' ? '已发送引导' : '已打断并发送'
    },
    async correct(target, content, append) {
      checkCurrent()
      if (!target.runtimeGuidance || !canGuide || running !== append)
        throw new Error('当前回复状态已改变')
      if (!append && !editableGuidance(readMessages(address), target.id))
        throw new Error('只能修改最后一轮已完成的引导')
      const prompt = content.trim()
        ? '请以这条修正后的引导为准：\n\n' + content
        : '请以这些附件作为修正后的引导继续。'
      const message = pendingMessage(prompt, target.attachments ?? [], selection)
      if (!append) message.guidanceCorrection = { clientGuidanceId: target.id, content }
      await queue.direct(message, append ? 'guide' : 'queue')
    },
  }
  return { followUp, onIdle }
}
