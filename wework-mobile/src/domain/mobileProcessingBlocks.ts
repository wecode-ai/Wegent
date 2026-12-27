import {
  commandExecutionPayload,
  mergeCommandExecutionPayload,
} from '../../../packages/chat-core/src/command-execution'
import { mergeRuntimeConversationItem } from '../../../packages/chat-core/src/runtime-turn-merge'
import {
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
  preserveRequestUserInputResponse,
  requestUserInputPayloadKey,
} from '../../../packages/chat-core/src/runtime-user-input'
import {
  mergeProcessingBlockUpdate,
  settleWorkbenchProcessingBlock,
} from '../../../packages/chat-core/src/workbench-message-reducer'
import type {
  ChatBlockStatus,
  ChatFileChangesSummary,
  ChatMessage,
  ChatProcessingBlock,
  ChatSubagentBlock,
  ChatToolBlock,
} from '@/types/runtime'

export function finalizeBlocks(
  blocks: ChatProcessingBlock[] | undefined,
  status: 'done' | 'error'
): ChatProcessingBlock[] | undefined {
  return blocks?.map(block =>
    block.type === 'tool' &&
    block.toolName === 'conversation_guidance' &&
    isActiveStatus(block.status)
      ? { ...block, status: 'error', completedAt: Date.now() }
      : block.type === 'subagent' || block.type === 'tool'
        ? (settleWorkbenchProcessingBlock(block, status) as typeof block)
        : isTerminalBlockStatus(block.status)
          ? block
          : { ...block, status, completedAt: block.completedAt ?? Date.now() }
  )
}

export function normalizeBlockStatus(status?: string): ChatBlockStatus {
  const normalized = status
    ?.trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  if (normalized === 'generating_arguments') return 'generating_arguments'
  if (normalized === 'streaming') return 'streaming'
  if (['done', 'completed', 'complete', 'success', 'succeeded'].includes(normalized ?? ''))
    return 'done'
  if (['error', 'failed', 'failure'].includes(normalized ?? '')) return 'error'
  return 'pending'
}

export function isActiveStatus(status: ChatBlockStatus): boolean {
  return ['generating_arguments', 'pending', 'streaming'].includes(status)
}

export function isTerminalBlockStatus(status: ChatBlockStatus): boolean {
  return status === 'done' || status === 'error'
}

export interface BlockUpdates {
  content?: string
  contentDelta?: string
  toolInput?: Record<string, unknown>
  toolOutput?: unknown
  toolOutputDelta?: string
  renderPayload?: unknown
  fileChanges?: ChatFileChangesSummary
  status?: ChatBlockStatus
  completedAt?: number
  durationMs?: number
  output?: string
  summary?: string
  parentToolUseId?: string
  agentStatus?: 'running' | 'done' | 'interrupted'
}

export function applyMobileBlockUpdate(
  block: ChatProcessingBlock,
  updates: BlockUpdates
): ChatProcessingBlock {
  if (block.type === 'subagent')
    return mergeProcessingBlockUpdate(block, updates) as ChatSubagentBlock
  const status = updates.status ?? block.status
  const timing = {
    ...(updates.parentToolUseId !== undefined && { parentToolUseId: updates.parentToolUseId }),
    ...(updates.durationMs !== undefined && { durationMs: Math.max(0, updates.durationMs) }),
    ...((updates.completedAt !== undefined || isTerminalBlockStatus(status)) && {
      completedAt:
        updates.completedAt ??
        (updates.durationMs !== undefined
          ? block.createdAt + Math.max(0, updates.durationMs)
          : (block.completedAt ?? Date.now())),
    }),
  }
  if (block.type === 'tool') {
    return {
      ...block,
      ...timing,
      status,
      ...(updates.toolInput && { toolInput: updates.toolInput }),
      ...(updates.toolOutput !== undefined && { toolOutput: updates.toolOutput }),
      ...(updates.toolOutputDelta !== undefined && {
        toolOutput: `${block.toolOutput ?? ''}${updates.toolOutputDelta}`,
      }),
      ...(updates.renderPayload !== undefined && {
        renderPayload: mergeCommandExecutionPayload(block.renderPayload, updates.renderPayload),
      }),
    }
  }
  if (block.type === 'file_changes') {
    return {
      ...block,
      ...timing,
      status,
      ...(updates.fileChanges && { fileChanges: updates.fileChanges }),
    }
  }
  return {
    ...block,
    ...timing,
    status,
    ...(updates.content !== undefined && { content: updates.content }),
    ...(updates.contentDelta !== undefined && {
      content: `${block.content}${updates.contentDelta}`,
    }),
  }
}

export function updateMobileToolBlocks(
  messages: ChatMessage[],
  update: (block: ChatToolBlock) => ChatToolBlock
): ChatMessage[] {
  return messages.map(message => {
    if (!message.blocks) return message
    let blocks: ChatProcessingBlock[] | undefined
    for (let index = 0; index < message.blocks.length; index++) {
      const block = message.blocks[index]!
      if (block.type !== 'tool') continue
      const next = update(block)
      if (next === block) continue
      blocks ??= message.blocks.slice()
      blocks[index] = next
    }
    return blocks ? { ...message, blocks } : message
  })
}

// The latest page owns the reply, but an older yield cannot reopen an observed exit.
// On prepend the existing page wins, so the incoming page supplies any missing exits.
export function preserveMobileToolState(
  previous: ChatMessage[],
  snapshot: ChatMessage[],
  commandHistory?: ChatMessage[]
): ChatMessage[] {
  const inputs = new Map<string, ChatToolBlock>()
  const exits = new Map<string, Map<string, ChatToolBlock>>()
  const indexTools = (messages: ChatMessage[]) => {
    for (const message of messages) {
      for (const block of message.blocks ?? []) {
        if (block.type !== 'tool') continue
        if (messages === previous && isRequestUserInputBlock(block)) inputs.set(block.id, block)
        if (
          messages !== commandHistory ||
          !isTerminalBlockStatus(block.status) ||
          !commandExecutionPayload(block)
        )
          continue
        let turn = exits.get(block.subtaskId)
        if (!turn) {
          turn = new Map()
          exits.set(block.subtaskId, turn)
        }
        turn.set(block.id, block)
      }
    }
  }
  indexTools(previous)
  if (commandHistory && commandHistory !== previous) indexTools(commandHistory)
  if (!inputs.size && !exits.size) return snapshot

  return updateMobileToolBlocks(snapshot, block => {
    const exited = exits.get(block.subtaskId)?.get(block.id)
    if (exited && !isTerminalBlockStatus(block.status)) {
      const merged = mergeRuntimeConversationItem(
        { id: block.id, type: 'block', block: exited },
        { id: block.id, type: 'block', block },
        false
      )
      if (merged.block.type === 'tool') return merged.block
    }
    return preserveInput(inputs.get(block.id), block)
  })
}

function preserveInput(local: ChatToolBlock | undefined, block: ChatToolBlock): ChatToolBlock {
  if (
    !local ||
    local === block ||
    !isRequestUserInputBlock(local) ||
    !isRequestUserInputBlock(block)
  )
    return block
  if (
    requestUserInputPayloadKey(local.renderPayload) !==
    requestUserInputPayloadKey(block.renderPayload)
  )
    return block
  if (
    local.renderPayload.interactionStatus === 'cancelled' &&
    isPendingRequestUserInputBlock(block)
  )
    return local
  return preserveRequestUserInputResponse(local, block) as ChatToolBlock
}
