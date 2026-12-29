import {
  createRuntimeConversationApi,
  runtimeContinuationModelFields,
} from '../../../packages/chat-core/src/runtime-conversation-api'
import type {
  ModelSelectionConfig,
  RuntimeAttachmentInput,
  RuntimeSendOptions,
  RuntimeTaskAddress,
} from '@/types/runtime'

export function assertRemoteAttachments({
  attachmentIds,
  localAttachments,
}: RuntimeAttachmentInput) {
  if (localAttachments !== undefined || attachmentIds?.some(id => id <= 0))
    throw new Error('本机附件不能发送到其他设备，请重新添加附件')
}

function remoteFiles(files: RuntimeAttachmentInput) {
  assertRemoteAttachments(files)
  const { attachmentIds } = files
  return attachmentIds?.length ? { attachmentIds } : {}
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
      const { interrupt, guidanceCorrection, queueIfBusy, initialGoal } = options
      const send = interrupt ? work.interruptAndSendRuntimeMessage : work.sendRuntimeMessage
      return send({
        address,
        message,
        clientUserMessageId,
        ...runtimeContinuationModelFields(modelSelection),
        ...remoteFiles(options),
        ...(guidanceCorrection ? { guidanceCorrection } : {}),
        ...(queueIfBusy ? { queueIfBusy } : {}),
        ...(initialGoal ? { initialGoal } : {}),
      })
    },
    guideTask(
      address: RuntimeTaskAddress,
      message: string,
      clientGuidanceId: string,
      files: RuntimeAttachmentInput = {}
    ) {
      return work.guideRuntimeTask({
        address,
        message,
        clientGuidanceId,
        ...remoteFiles(files),
      })
    },
  }
}
