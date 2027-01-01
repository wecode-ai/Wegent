import { isCloudModelType } from '../../../packages/chat-core/src/local-runtime-model'
import { editableGuidance } from '@/domain/editableGuidance'
import * as Crypto from 'expo-crypto'
import { useLayoutEffect, useMemo, type RefObject } from 'react'
import {
  FollowUpQueue,
  FollowUpRegistry,
  pendingMessage,
  type FollowUpHost,
  type MobileFollowUp,
} from '../domain/followUpQueue'
export type { MobileFollowUp } from '../domain/followUpQueue'
import { runtimeTaskKey, runtimeTranscriptKey } from '@/domain/runtimeTaskLifecycle'
import type {
  ChatMessage,
  ModelSelectionConfig,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
} from '@/types/runtime'

function useRegistry(api: FollowUpHost['api'], scope: string | null | undefined) {
  const registry = useMemo(() => new FollowUpRegistry(), [api, scope])
  useLayoutEffect(() => {
    registry.active = true
    return () => {
      registry.active = false
    }
  }, [registry])
  return registry
}
interface Options extends FollowUpHost {
  address: RuntimeTaskAddress | null
  current: RefObject<RuntimeTaskAddress | null>
  task?: RuntimeTaskSummary
  selection: ModelSelectionConfig | null
  preference: 'queue' | 'guide'
  running: boolean
  historyLoaded: boolean
  accessRevoked?: boolean
  backendIdentity: string | null
  ownsLocal: (device: string) => boolean
  localScope?: string
  readMessages: (address: RuntimeTaskAddress) => ChatMessage[]
}

export function useMobileFollowUp(options: Options) {
  const {
    api,
    lifecycle,
    publish,
    captureReceipt,
    confirmIdle,
    address,
    task,
    selection,
    running,
    historyLoaded,
    accessRevoked,
    current,
    readMessages,
  } = options
  const local = useRegistry(api, options.localScope)
  local.backendIdentity = options.backendIdentity
  const remote = useRegistry(api, options.backendIdentity)
  const registry = address && options.ownsLocal(address.deviceId) ? local : remote
  const key = address && runtimeTaskKey(address)
  const scope = address && runtimeTranscriptKey(address)
  const queue = useMemo(
    () =>
      address && key
        ? (registry.get(address) ??
          new FollowUpQueue(
            { api, lifecycle, publish, captureReceipt, confirmIdle },
            registry,
            address
          ))
        : null,
    [registry, scope, api, lifecycle, publish, captureReceipt, confirmIdle]
  )
  useLayoutEffect(() => {
    // An empty queue can be rebuilt on navigation while its grant is still denied.
    if (accessRevoked) queue?.suspend()
    queue?.observe(running, task, historyLoaded && !accessRevoked)
  }, [queue, running, task, historyLoaded, accessRevoked])
  const revoke = useMemo(
    () => (target: RuntimeTaskAddress | ReadonlySet<string>) => {
      // Empty queues are not registered until the first draft is added.
      if (
        queue &&
        address &&
        ('taskId' in target ? runtimeTranscriptKey(target) === scope : target.has(address.deviceId))
      )
        queue.suspend()
      local.revoke(target)
      remote.revoke(target)
    },
    [address, local, queue, remote, scope]
  )
  const onIdle = useMemo(
    () => (target: RuntimeTaskAddress) => {
      local.onIdle(target, lifecycle)
      remote.onIdle(target, lifecycle)
    },
    [local, remote, lifecycle]
  )
  const hasQueued = useMemo(
    () => (target: RuntimeTaskAddress) =>
      Boolean(local.get(target)?.hasQueuedMessage || remote.get(target)?.hasQueuedMessage),
    [local, remote]
  )
  if (!address || !key || !queue) return { onIdle, revoke, hasQueued }
  const canGuide = (task?.runtime ?? address.runtime) === 'codex'
  const turn = lifecycle.activeTurn(key)
  const phase = task?.executionState?.phase
  // The composer selection may already describe the next turn.
  const persistent =
    canGuide &&
    running &&
    (turn ||
      ((phase === 'starting' || phase === 'running') &&
        lifecycle.canGuideTurn(key, running, task))) &&
    (turn?.persistent ?? task?.modelSelection?.options?.reasoning === 'persistent')
  const checkCurrent = () => {
    if (
      registry === local &&
      isCloudModelType(selection?.modelType) &&
      local.backendIdentity !== options.backendIdentity
    )
      throw new Error('云端账号已变化，请重新操作')
    if (!registry.active || !current.current || runtimeTranscriptKey(current.current) !== scope)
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
      return queue.submit(
        mode,
        pendingMessage(Crypto.randomUUID(), content, attachments, selection)
      )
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
      const message = pendingMessage(
        Crypto.randomUUID(),
        prompt,
        target.attachments ?? [],
        selection
      )
      if (!append) message.guidanceCorrection = { clientGuidanceId: target.id, content }
      await queue.direct(message, append ? 'guide' : 'queue')
    },
  }
  return { followUp, onIdle, revoke, hasQueued }
}
