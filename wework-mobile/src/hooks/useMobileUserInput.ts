import * as Crypto from 'expo-crypto'
import { useCallback, useRef, type RefObject } from 'react'
import {
  requestUserInputResponseKey,
  requestUserInputResponseText,
} from '../../../packages/chat-core/src/runtime-user-input'

import type { CaptureReceipt } from '@/domain/followUpQueue'
import {
  inputOwners,
  isAsyncRequestUserInputPayload,
  pendingMobileUserInput,
  requestUserInputPayloadKey,
} from '@/domain/requestUserInput'
import { runtimeTranscriptKey } from '@/domain/runtimeTaskLifecycle'
import { liveMessages } from '@/domain/transcriptRows'
import { isReceiptDisconnect } from '@/services/mobileAbort'
import type { RuntimeApi } from '@/services/runtimeApi'
import type {
  ChatMessage,
  ModelSelectionConfig,
  RequestUserInputPayload,
  RequestUserInputResponse,
  RuntimeTaskAddress,
} from '@/types/runtime'

interface MobileUserInputOptions {
  pendingSignals?: import('@/domain/pendingSignals').PendingSignals
  api: RuntimeApi
  currentAddress: RefObject<RuntimeTaskAddress | null>
  messages: ChatMessage[]
  readMessages: (address: RuntimeTaskAddress) => ChatMessage[]
  captureReceipt: CaptureReceipt
  confirmIdle?: (address: RuntimeTaskAddress) => Promise<boolean>
  readTurn: (address: RuntimeTaskAddress) => {
    running: boolean
    canGuide?: boolean
    subtaskId?: string
  }
  modelSelection: ModelSelectionConfig | null
  captureTurnStart: (address: RuntimeTaskAddress) => () => void
}

export function useMobileUserInput(options: MobileUserInputOptions) {
  const inFlight = useRef(new Set<string>())
  const optionsRef = useRef(options)
  optionsRef.current = options
  const owner = inputOwners.get(liveMessages(options.messages))
  const pendingFor = useCallback(
    (key: string | null) => {
      const address = optionsRef.current.currentAddress.current
      if (!address || !key) throw new Error('问题缺少有效的会话标识，请刷新会话')
      const messages = optionsRef.current.readMessages(address)
      if (inputOwners.get(messages) !== owner) throw new Error('会话已切换，请查看当前问题')
      const pending = pendingMobileUserInput(messages)
      const current = pending.get(key)
      if (!current) throw new Error('此问题已处理或不再等待回答')
      const operationKey = JSON.stringify([runtimeTranscriptKey(address), owner, key])
      return { address, pending, current, operationKey }
    },
    [owner]
  )

  const respond = useCallback(
    async (response: RequestUserInputResponse): Promise<boolean> => {
      const { api, captureReceipt, readTurn, modelSelection, captureTurnStart, pendingSignals } =
        optionsRef.current
      const {
        address,
        current: payload,
        operationKey,
      } = pendingFor(requestUserInputResponseKey(response))
      if (inFlight.current.has(operationKey)) return false
      const release = pendingSignals?.acquire(
        JSON.stringify([address.deviceId, address.taskId, requestUserInputResponseKey(response)])
      )
      if (pendingSignals && !release) return false
      const applyReceipt = captureReceipt(address)
      inFlight.current.add(operationKey)
      try {
        if (!isAsyncRequestUserInputPayload(payload)) {
          const result = await api.respondToUserInput(address, response)
          if (!result.accepted) throw new Error(result.error || '回答未被执行器接受')
          pendingSignals?.answered(address, response)
          applyReceipt({ type: 'user-input-response', response })
          return true
        }
        const message = requestUserInputResponseText(response)
        const { running, subtaskId, canGuide } = readTurn(address)
        const id = Crypto.randomUUID()
        let guidance = running
        let confirmTurn: (() => void) | undefined
        try {
          if (running) {
            const result =
              canGuide === false ? undefined : await api.guideTask(address, message, id)
            if (!result || result.accepted === false || result.success === false) {
              if (canGuide !== false && result?.code !== 'no_active_turn')
                throw new Error(result?.error || '回答未被执行器接受')
              if (!(await optionsRef.current.confirmIdle?.(address)))
                throw new Error(result?.error || '任务状态尚未确认，请重试')
              const latest = pendingFor(requestUserInputResponseKey(response))
              if (latest.operationKey !== operationKey || readTurn(address).running) return false
              guidance = false
            }
          }
          if (!guidance) {
            confirmTurn = captureTurnStart(address)
            if (!modelSelection) throw new Error('请选择可用模型后重试')
            const result = await api.sendMessage(address, message, id, modelSelection)
            if (!result?.accepted) throw new Error(result?.error || '回答未被执行器接受')
          }
        } catch (cause) {
          if (
            !isReceiptDisconnect(cause) ||
            !applyReceipt({
              type: 'confirm-delivery',
              id,
              guidance,
              subtaskId: guidance ? subtaskId : undefined,
            })
          )
            throw cause
        }
        pendingSignals?.answered(address, response)
        if (!applyReceipt({ type: 'user-input-response', response }) || !confirmTurn) return true
        applyReceipt({ type: 'optimistic-user', id, content: message, createdAt: Date.now() })
        applyReceipt({ type: 'user-delivered', id })
        confirmTurn()
        return true
      } finally {
        release?.()
        inFlight.current.delete(operationKey)
      }
    },
    [pendingFor]
  )

  const skip = useCallback(
    async (payload: RequestUserInputPayload): Promise<boolean> => {
      const { api, captureReceipt } = optionsRef.current
      const { address, current, pending, operationKey } = pendingFor(
        requestUserInputPayloadKey(payload)
      )
      if ((current.interactionKind ?? current.interaction_kind) === 'mcp_form') {
        return respond({
          requestId: current.requestId ?? current.request_id,
          itemId: current.itemId ?? current.item_id,
          interactionScope: current.interactionScope,
          answers: {},
        })
      }
      if (inFlight.current.has(operationKey)) return false
      const applyReceipt = captureReceipt(address)
      inFlight.current.add(operationKey)
      const pendingKeys = [...pending.keys()]
      try {
        const result = await api.cancelTask(address)
        if (!result.accepted) throw new Error(result.error || '跳过问题失败')
        optionsRef.current.pendingSignals?.changed(address)
        for (const pendingKey of pendingKeys)
          applyReceipt({ type: 'user-input-cancelled', key: pendingKey })
        return true
      } finally {
        inFlight.current.delete(operationKey)
      }
    },
    [respond, pendingFor]
  )

  return { respondToUserInput: respond, skipUserInput: skip }
}
