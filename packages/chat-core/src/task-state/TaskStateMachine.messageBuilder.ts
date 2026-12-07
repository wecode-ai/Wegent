// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { TaskDetailSubtask } from '../api-types'
import type { ImageBlock } from '../message-blocks'
import { mergeMessageBlock } from './TaskStateMachine.blockMerging'
import type {
  MessageStatus,
  StreamingRecoveryPayload,
  SyncOptions,
  UnifiedMessage,
} from './TaskStateMachine.types'

interface BuildMessagesParams {
  currentMessages: Map<string, UnifiedMessage>
  subtasks: TaskDetailSubtask[]
  syncOptions: SyncOptions
  streamRecovery?: StreamingRecoveryPayload
}

export function mergeHistoricalAssistant(
  historical: UnifiedMessage,
  live: UnifiedMessage
): UnifiedMessage {
  const liveBlocks = new Map(live.result?.blocks?.map(block => [block.id, block]))
  const blocks = (historical.result?.blocks ?? []).map(block => {
    const update = liveBlocks.get(block.id)
    liveBlocks.delete(block.id)
    return update ? mergeMessageBlock(block, update) : block
  })
  blocks.push(...liveBlocks.values())
  const content = live.content || historical.content
  return {
    ...historical,
    ...live,
    id: historical.id,
    content,
    timestamp: historical.timestamp,
    messageId: historical.messageId ?? live.messageId,
    inherited: historical.inherited ?? live.inherited,
    status: live.messageId === undefined ? historical.status : live.status,
    result: { ...historical.result, ...live.result, value: content, blocks },
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function getImageConfig(subtask?: TaskDetailSubtask): Record<string, unknown> | null {
  const result = asRecord(subtask?.result)
  return asRecord(result?.image_config)
}

function findImageConfigForAssistantSubtask(
  subtasks: TaskDetailSubtask[],
  assistantIndex: number
): Record<string, unknown> | null {
  const assistantConfig = getImageConfig(subtasks[assistantIndex])
  if (assistantConfig) return assistantConfig

  for (let index = assistantIndex - 1; index >= 0; index -= 1) {
    const candidate = subtasks[index]
    const isUserMessage = candidate.role === 'USER' || candidate.role?.toUpperCase() === 'USER'
    if (!isUserMessage) continue

    return getImageConfig(candidate)
  }

  return null
}

function ensureRunningImagePlaceholder(
  result: UnifiedMessage['result'],
  imageConfig: Record<string, unknown> | null,
  subtaskId: number,
  createdAt: string
): UnifiedMessage['result'] {
  if (!imageConfig || result?.blocks?.length) {
    return result
  }

  const imageSize = typeof imageConfig.size === 'string' ? imageConfig.size : undefined
  const placeholder: ImageBlock = {
    id: `image-placeholder-${subtaskId}`,
    type: 'image',
    status: 'streaming',
    is_placeholder: true,
    image_urls: [],
    image_attachment_ids: [],
    image_count: 0,
    content: '',
    timestamp: new Date(createdAt).getTime(),
    ...(imageSize && { image_size: imageSize }),
  }

  return {
    ...result,
    blocks: [placeholder],
  }
}

/**
 * Build messages from backend subtasks.
 *
 * Content priority for RUNNING AI messages:
 * 1. Redis cached_content (most recent, updated every 1s)
 * 2. Existing message content in state
 * 3. Backend DB subtask.result.value (least recent, updated every 5s)
 */
export function buildMessagesFromSubtasks({
  currentMessages,
  subtasks,
  syncOptions,
  streamRecovery,
}: BuildMessagesParams): Map<string, UnifiedMessage> {
  const { teamName, isGroupChat, currentUserId, currentUserName, forceClean } = syncOptions

  const validSubtaskIds = new Set(subtasks.map(s => s.id))

  let messages: Map<string, UnifiedMessage>
  if (forceClean && currentMessages.size > 0) {
    messages = new Map()
    for (const [msgId, msg] of currentMessages) {
      if (!msg.subtaskId || validSubtaskIds.has(msg.subtaskId)) {
        messages.set(msgId, msg)
      }
    }
  } else {
    messages = new Map(currentMessages)
  }

  const existingSubtaskIds = new Set<number>()
  let existingUserMessageCount = 0
  for (const msg of messages.values()) {
    if (msg.subtaskId) {
      existingSubtaskIds.add(msg.subtaskId)
    }
    // Older pages are outside the recovery snapshot and cannot satisfy it.
    if (msg.type === 'user' && (!msg.subtaskId || validSubtaskIds.has(msg.subtaskId))) {
      existingUserMessageCount++
    }
  }

  const incomingUserSubtasks = subtasks.filter(
    s => s.role === 'USER' || s.role?.toUpperCase() === 'USER'
  )

  for (let subtaskIndex = 0; subtaskIndex < subtasks.length; subtaskIndex += 1) {
    const subtask = subtasks[subtaskIndex]
    const isUserMessage = subtask.role === 'USER' || subtask.role?.toUpperCase() === 'USER'
    const messageId = isUserMessage ? `user-backend-${subtask.id}` : `ai-${subtask.id}`

    const existingMessage = currentMessages.get(messageId)
    const hasFrontendError =
      existingMessage && existingMessage.status === 'error' && existingMessage.error
    const subtaskResult = subtask.result as UnifiedMessage['result']

    if (!isUserMessage && subtask.status === 'RUNNING') {
      const existingAiMessage = messages.get(messageId)
      const backendContent = typeof subtaskResult?.value === 'string' ? subtaskResult.value : ''
      let bestContent = backendContent

      if (existingAiMessage && existingAiMessage.content.length > bestContent.length) {
        bestContent = existingAiMessage.content
      }

      if (
        streamRecovery &&
        streamRecovery.subtask_id === subtask.id &&
        streamRecovery.cached_content &&
        streamRecovery.cached_content.length > bestContent.length
      ) {
        bestContent = streamRecovery.cached_content
      }

      // Use the emitted placeholder before synthesizing one from generation settings.
      const recoveredBlocks =
        streamRecovery?.subtask_id === subtask.id ? streamRecovery.blocks : undefined
      const resultWithRecoveredBlocks =
        !subtaskResult?.blocks?.length && recoveredBlocks?.length
          ? { ...subtaskResult, blocks: recoveredBlocks }
          : subtaskResult
      const runningResult = ensureRunningImagePlaceholder(
        resultWithRecoveredBlocks,
        findImageConfigForAssistantSubtask(subtasks, subtaskIndex),
        subtask.id,
        subtask.created_at
      )

      messages.set(messageId, {
        id: messageId,
        type: 'ai',
        status: hasFrontendError ? 'error' : 'streaming',
        content: bestContent,
        timestamp: existingAiMessage?.timestamp || new Date(subtask.created_at).getTime(),
        subtaskId: subtask.id,
        inherited: subtask.inherited ?? existingAiMessage?.inherited,
        messageId: subtask.message_id,
        attachments: subtask.attachments,
        contexts: subtask.contexts ?? existingAiMessage?.contexts,
        botName: subtask.bots?.[0]?.name || teamName,
        subtaskStatus: subtask.status,
        result: runningResult,
        error: hasFrontendError ? existingMessage?.error : undefined,
        errorType: hasFrontendError ? existingMessage?.errorType : undefined,
        reasoningContent: existingAiMessage?.reasoningContent,
      })
      continue
    }

    if (!isUserMessage && subtask.status === 'PENDING') {
      continue
    }

    const existingSnapshotMessage = messages.get(messageId)
    if (existingSnapshotMessage && !isUserMessage) {
      const backendContent = typeof subtaskResult?.value === 'string' ? subtaskResult.value : ''
      const nextStatus: MessageStatus =
        subtask.status === 'FAILED' || subtask.status === 'CANCELLED' || hasFrontendError
          ? 'error'
          : 'completed'

      messages.set(messageId, {
        ...existingSnapshotMessage,
        contexts: subtask.contexts ?? existingSnapshotMessage.contexts,
        status: nextStatus,
        content:
          backendContent.length > existingSnapshotMessage.content.length
            ? backendContent
            : existingSnapshotMessage.content,
        messageId: subtask.message_id,
        inherited: subtask.inherited ?? existingSnapshotMessage.inherited,
        subtaskStatus: subtask.status,
        result: subtaskResult,
        error: hasFrontendError ? existingMessage?.error : subtask.error_message || undefined,
        errorType: hasFrontendError
          ? existingMessage?.errorType
          : ((subtaskResult as Record<string, unknown>)?.error_type as string | undefined),
        isReasoningStreaming: false,
      })
      continue
    }

    if (existingSubtaskIds.has(subtask.id)) {
      continue
    }

    if (messages.has(messageId)) {
      continue
    }

    if (isUserMessage && existingUserMessageCount >= incomingUserSubtasks.length) {
      continue
    }

    let status: MessageStatus = 'completed'
    if (subtask.status === 'FAILED' || subtask.status === 'CANCELLED') {
      status = 'error'
    } else if (hasFrontendError) {
      status = 'error'
    }

    const content = isUserMessage
      ? subtask.prompt || ''
      : typeof subtaskResult?.value === 'string'
        ? subtaskResult.value
        : ''

    const errorField = hasFrontendError
      ? existingMessage?.error
      : subtask.error_message || undefined

    const errorTypeField = hasFrontendError
      ? existingMessage?.errorType
      : ((subtaskResult as Record<string, unknown>)?.error_type as string | undefined)

    messages.set(messageId, {
      id: messageId,
      type: isUserMessage ? 'user' : 'ai',
      status,
      content,
      timestamp: new Date(subtask.created_at).getTime(),
      subtaskId: subtask.id,
      inherited: subtask.inherited,
      messageId: subtask.message_id,
      attachments: subtask.attachments,
      contexts: subtask.contexts,
      botName: !isUserMessage && subtask.bots?.[0]?.name ? subtask.bots[0].name : teamName,
      senderUserName:
        subtask.sender_user_name ||
        (isUserMessage && subtask.sender_user_id === currentUserId ? currentUserName : undefined),
      senderUserId: subtask.sender_user_id || (isUserMessage ? currentUserId : undefined),
      shouldShowSender: isGroupChat && isUserMessage,
      subtaskStatus: subtask.status,
      result: subtaskResult,
      error: errorField,
      errorType: errorTypeField,
    })
  }

  return messages
}
