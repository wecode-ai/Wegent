import * as Crypto from 'expo-crypto'
import { useCallback, useRef, type RefObject } from 'react'
import {
  requestUserInputResponseKey,
  requestUserInputResponseText,
} from '../../../packages/chat-core/src/runtime-user-input'

import type { CaptureReceipt } from '@/domain/followUpQueue'
import {
  isAsyncRequestUserInputPayload,
  pendingMobileUserInput,
  requestUserInputPayloadKey,
} from '@/domain/requestUserInput'
import { runtimeTranscriptKey } from '@/domain/runtimeTaskLifecycle'
import type { RuntimeApi } from '@/services/runtimeApi'
import type {
  ChatMessage,
  ModelSelectionConfig,
  RequestUserInputPayload,
  RequestUserInputResponse,
  RuntimeTaskAddress,
} from '@/types/runtime'

interface MobileUserInputOptions {
  api: RuntimeApi
  currentAddress: RefObject<RuntimeTaskAddress | null>
  readMessages: (address: RuntimeTaskAddress) => ChatMessage[]
  captureReceipt: CaptureReceipt
  isRunning: (address: RuntimeTaskAddress) => boolean
  modelSelection: ModelSelectionConfig | null
  captureTurnStart: (address: RuntimeTaskAddress) => () => void
}

export function useMobileUserInput(options: MobileUserInputOptions) {
  const inFlight = useRef(new Set<string>())
  const optionsRef = useRef(options)
  optionsRef.current = options

  const respond = useCallback(async (response: RequestUserInputResponse): Promise<boolean> => {
    const {
      api,
      currentAddress,
      readMessages,
      captureReceipt,
      isRunning,
      modelSelection,
      captureTurnStart,
    } = optionsRef.current
    const address = currentAddress.current
    const key = requestUserInputResponseKey(response)
    if (!address || !key) throw new Error('问题缺少有效的会话标识，请刷新会话')
    const payload = pendingMobileUserInput(readMessages(address)).get(key)
    if (!payload) throw new Error('此问题已处理或不再等待回答')
    const operationKey = `${runtimeTranscriptKey(address)}:${key}`
    if (inFlight.current.has(operationKey)) return false
    const applyReceipt = captureReceipt(address)
    inFlight.current.add(operationKey)
    try {
      if (isAsyncRequestUserInputPayload(payload)) {
        const message = requestUserInputResponseText(response)
        if (isRunning(address)) {
          const result = await api.guideTask(address, message, Crypto.randomUUID())
          if (result.accepted === false || result.success === false)
            throw new Error(result.error || '回答未被执行器接受')
        } else {
          if (!modelSelection) throw new Error('请选择可用模型后重试')
          const id = Crypto.randomUUID()
          const confirmTurn = captureTurnStart(address)
          const result = await api.sendMessage(address, message, id, modelSelection)
          if (!result.accepted) throw new Error(result.error || '回答未被执行器接受')
          if (!applyReceipt({ type: 'user-input-response', response })) return true
          applyReceipt({
            type: 'optimistic-user',
            id,
            content: message,
            createdAt: Date.now(),
          })
          applyReceipt({ type: 'user-delivered', id })
          confirmTurn()
          return true
        }
      } else {
        const result = await api.respondToUserInput(address, response)
        if (!result.accepted) throw new Error(result.error || '回答未被执行器接受')
      }
      applyReceipt({ type: 'user-input-response', response })
      return true
    } finally {
      inFlight.current.delete(operationKey)
    }
  }, [])

  const skip = useCallback(
    async (payload: RequestUserInputPayload): Promise<boolean> => {
      const { api, currentAddress, readMessages, captureReceipt } = optionsRef.current
      const address = currentAddress.current
      const key = requestUserInputPayloadKey(payload)
      if (!address || !key) throw new Error('问题缺少有效的会话标识，请刷新会话')
      const pending = pendingMobileUserInput(readMessages(address))
      const current = pending.get(key)
      if (!current) throw new Error('此问题已处理或不再等待回答')
      if ((current.interactionKind ?? current.interaction_kind) === 'mcp_form') {
        return respond({
          requestId: current.requestId ?? current.request_id,
          itemId: current.itemId ?? current.item_id,
          interactionScope: current.interactionScope,
          answers: {},
        })
      }
      const operationKey = `${runtimeTranscriptKey(address)}:${key}`
      if (inFlight.current.has(operationKey)) return false
      const applyReceipt = captureReceipt(address)
      inFlight.current.add(operationKey)
      const pendingKeys = [...pending.keys()]
      try {
        const result = await api.cancelTask(address)
        if (!result.accepted) throw new Error(result.error || '跳过问题失败')
        for (const pendingKey of pendingKeys)
          applyReceipt({ type: 'user-input-cancelled', key: pendingKey })
        return true
      } finally {
        inFlight.current.delete(operationKey)
      }
    },
    [respond]
  )

  return { respondToUserInput: respond, skipUserInput: skip }
}
