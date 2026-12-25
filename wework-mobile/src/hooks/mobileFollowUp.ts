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
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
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
    queue?.observe(running, task)
  }, [queue, running, task])
  const onIdle = useMemo(
    () => (target: RuntimeTaskAddress) => {
      const id = runtimeTaskKey(target)
      const pending = local.get(id) ?? remote.get(id)
      pending?.observe(false)
    },
    [local, remote]
  )
  if (!address || !key || !queue) return { onIdle }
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
  return { followUp, onIdle }
}
