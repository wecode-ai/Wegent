// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useEffect } from 'react'
import type { ChatEventHandlers } from '@/contexts/SocketContext'

interface UseGuidanceSocketHandlersOptions {
  taskId?: number | null
  registerChatHandlers: (handlers: ChatEventHandlers) => () => void
  markGuidanceApplied: (guidanceId: string) => void
  markGuidanceExpired: (guidanceId: string, error?: string, requiresManualSend?: boolean) => void
  expiredMessage: string
}

export function useGuidanceSocketHandlers({
  taskId,
  registerChatHandlers,
  markGuidanceApplied,
  markGuidanceExpired,
  expiredMessage,
}: UseGuidanceSocketHandlersOptions) {
  useEffect(() => {
    if (!taskId) return

    return registerChatHandlers({
      onBlockCreated: ({ task_id, block }) => {
        if (task_id === taskId && block.type === 'guidance' && block.guidance_id) {
          markGuidanceApplied(block.guidance_id)
        }
      },
      onGuidanceApplied: payload => {
        if (payload.task_id === taskId) {
          markGuidanceApplied(payload.guidance_id)
        }
      },
      onGuidanceExpired: payload => {
        if (payload.task_id === taskId) {
          payload.guidance_ids.forEach(id =>
            markGuidanceExpired(id, expiredMessage, payload.cancelled)
          )
        }
      },
    })
  }, [expiredMessage, markGuidanceApplied, markGuidanceExpired, registerChatHandlers, taskId])
}
