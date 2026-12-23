import type { RuntimeApi } from '@/services/runtimeApi'
import type { RuntimeTaskAddress, ModelSelectionConfig } from '@/types/runtime'
import { runtimeTaskKey } from '../domain/runtimeTaskLifecycle'
import type { MobileRuntimeState } from './mobileRuntimeTypes'

export function mobileFollowUp(
  api: Pick<RuntimeApi, 'sendMessage' | 'guideTask'>,
  currentAddress: RuntimeTaskAddress,
  currentAddressRef: { current: RuntimeTaskAddress | null },
  runtime: string | undefined,
  modelSelection: ModelSelectionConfig | null,
  randomUUID: () => string
): NonNullable<MobileRuntimeState['followUp']> {
  const canGuide = (runtime ?? currentAddress.runtime) === 'codex'
  return {
    canGuide,
    async submit(mode, message, attachmentIds) {
      const address = currentAddress
      if (
        !currentAddressRef.current ||
        runtimeTaskKey(currentAddressRef.current) !== runtimeTaskKey(address)
      )
        throw new Error('会话已切换')
      const id = randomUUID()
      if (mode === 'guide') {
        if (!canGuide) throw new Error('当前执行器不支持引导')
        const result = await api.guideTask(address, message, id, attachmentIds)
        if (result.accepted === false || result.success === false)
          throw new Error(result.error || '引导未被执行器接受')
        return '已发送引导'
      }
      if (!modelSelection) throw new Error('请选择可用模型')
      const result = await api.sendMessage(address, message, id, modelSelection, {
        attachmentIds,
        queueIfBusy: true,
      })
      if (!result.accepted) throw new Error(result.error || '发送未被执行器接受')
      if (result.status !== 'queued' && !result.sequenceQueued) return '已发送'
      return result.queuePosition ? `已加入队列，第${result.queuePosition}位` : '已加入队列'
    },
  }
}
