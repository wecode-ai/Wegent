import {
  createRuntimeConversationApi,
  runtimeContinuationModelFields,
} from '../../../packages/chat-core/src/runtime-conversation-api'
import type { RuntimeTaskAddress, ModelSelectionConfig, RuntimeSendOptions } from '@/types/runtime'

function remoteFiles(attachmentIds: number[] = []) {
  if (attachmentIds.some(id => id <= 0))
    throw new Error('本机附件不能发送到其他设备，请重新添加附件')
  return attachmentIds.length ? { attachmentIds } : {}
}

export function remoteMessages(request: <T>(path: string, init: RequestInit) => Promise<T>) {
  const work = createRuntimeConversationApi({
    get: (path, options) => request(path, { method: 'GET', signal: options?.signal }),
    post: (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) }),
  })
  return {
    cancelTask: work.cancelRuntimeTask,
    sendRuntimeMessage: work.sendRuntimeMessage,
    sendMessage(
      address: RuntimeTaskAddress,
      message: string,
      clientUserMessageId: string,
      modelSelection: ModelSelectionConfig,
      options: RuntimeSendOptions = {}
    ) {
      const { interrupt, attachmentIds, guidanceCorrection, queueIfBusy, initialGoal } = options
      const send = interrupt ? work.interruptAndSendRuntimeMessage : work.sendRuntimeMessage
      return send({
        address,
        message,
        clientUserMessageId,
        ...runtimeContinuationModelFields(modelSelection),
        ...remoteFiles(attachmentIds),
        ...(guidanceCorrection ? { guidanceCorrection } : {}),
        ...(queueIfBusy ? { queueIfBusy } : {}),
        ...(initialGoal ? { initialGoal } : {}),
      })
    },
    guideTask(
      address: RuntimeTaskAddress,
      message: string,
      clientGuidanceId: string,
      attachmentIds?: number[]
    ) {
      return work.guideRuntimeTask({
        address,
        message,
        clientGuidanceId,
        ...remoteFiles(attachmentIds),
      })
    },
  }
}
