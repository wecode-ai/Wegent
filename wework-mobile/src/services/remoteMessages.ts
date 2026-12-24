import type { RuntimeGuidanceResponse } from '../../../packages/chat-core/src/runtime-task-api-types'
import type {
  RuntimeTaskAddress,
  ModelSelectionConfig,
  RuntimeSendOptions,
  RuntimeSendResponse,
} from '@/types/runtime'

export function remoteMessages(request: <T>(path: string, init: RequestInit) => Promise<T>) {
  return {
    sendMessage(
      address: RuntimeTaskAddress,
      message: string,
      clientUserMessageId: string,
      modelSelection: ModelSelectionConfig,
      options: RuntimeSendOptions = {}
    ): Promise<RuntimeSendResponse> {
      const { attachmentIds = [], queueIfBusy, initialGoal } = options
      if (attachmentIds.some(id => id <= 0))
        throw new Error('本机附件不能发送到其他设备，请重新添加附件')
      return request(
        options.interrupt ? '/runtime-work/interrupt-and-send' : '/runtime-work/send',
        {
          method: 'POST',
          body: JSON.stringify({
            address,
            message,
            clientUserMessageId,
            modelSelection,
            ...(options.guidanceCorrection
              ? { guidanceCorrection: options.guidanceCorrection }
              : {}),
            ...(queueIfBusy ? { queueIfBusy } : {}),
            ...(initialGoal ? { initialGoal } : {}),
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          }),
        }
      )
    },
    guideTask(
      address: RuntimeTaskAddress,
      message: string,
      clientGuidanceId: string,
      attachmentIds: number[] = []
    ): Promise<RuntimeGuidanceResponse> {
      if (attachmentIds.some(id => id <= 0))
        throw new Error('本机附件不能发送到其他设备，请重新添加附件')
      return request('/runtime-work/guidance', {
        method: 'POST',
        body: JSON.stringify({
          address,
          message,
          clientGuidanceId,
          ...(attachmentIds.length ? { attachmentIds } : {}),
        }),
      })
    },
  }
}
