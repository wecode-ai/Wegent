import { useCallback, type MutableRefObject } from 'react'
import { conversationPinTarget } from '@/domain/conversationActions'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import type { IndexedConversation } from '@/domain/work'
import type { RuntimeApi } from '@/services/runtimeApi'
import { archiveMobileConversation } from '@/services/mobileConversationArchive'
import type { RuntimeTaskAddress } from '@/types/runtime'

interface Options {
  api: RuntimeApi
  tasks: ReadonlyMap<string, IndexedConversation>
  currentAddress: MutableRefObject<RuntimeTaskAddress | null>
  reloadWork: (deviceId: string) => Promise<unknown>
  setCurrentTitle: (title: string) => void
  forgetTranscript: (address: RuntimeTaskAddress) => void
  clearCurrentConversation: () => void
  setError: (error: string) => void
  setConnectionError: (error: string) => void
}

export function useConversationActions({
  api,
  tasks,
  currentAddress,
  reloadWork,
  setCurrentTitle,
  clearCurrentConversation,
  forgetTranscript,
  setError,
  setConnectionError,
}: Options) {
  const refreshAfterAction = useCallback(
    async (deviceId: string) => {
      try {
        await reloadWork(deviceId)
      } catch (cause) {
        setConnectionError(cause instanceof Error ? cause.message : String(cause))
      }
    },
    [reloadWork, setConnectionError]
  )
  const setConversationPinned = useCallback(
    async (address: RuntimeTaskAddress, pinned: boolean) => {
      const target = conversationPinTarget(tasks.get(runtimeTaskKey(address))?.item)
      if (!target) throw new Error('会话尚未建立，暂时无法置顶')
      const result = await api.setRuntimeTaskPinned({
        deviceId: target.deviceId,
        threadId: target.threadId,
        pinned,
      })
      if (!result.accepted) throw new Error(result.error || '无法更新会话置顶状态')
      await refreshAfterAction(target.deviceId)
    },
    [api, refreshAfterAction, tasks]
  )

  const renameConversation = useCallback(
    async (address: RuntimeTaskAddress, title: string) => {
      const result = await api.renameRuntimeTask({ address, title })
      if (!result.accepted) throw new Error(result.error || '重命名会话失败')
      if (
        currentAddress.current?.deviceId === address.deviceId &&
        currentAddress.current.taskId === address.taskId
      )
        setCurrentTitle(title)
      await refreshAfterAction(address.deviceId)
    },
    [api, currentAddress, refreshAfterAction, setCurrentTitle]
  )

  const archiveConversation = useCallback(
    async (address: RuntimeTaskAddress) => {
      const { cleanupError } = await archiveMobileConversation(api, address)
      forgetTranscript(address)
      if (
        currentAddress.current?.deviceId === address.deviceId &&
        currentAddress.current.taskId === address.taskId
      )
        clearCurrentConversation()
      if (cleanupError) setError(cleanupError)
      // The accepted archive is complete even if refreshing the list fails.
      await refreshAfterAction(address.deviceId)
    },
    [api, currentAddress, clearCurrentConversation, forgetTranscript, refreshAfterAction, setError]
  )

  return { setConversationPinned, renameConversation, archiveConversation }
}
