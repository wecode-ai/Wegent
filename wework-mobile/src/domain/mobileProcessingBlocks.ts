import { normalizeTurnFileChanges } from '../../../packages/chat-core/src/turn-file-changes'
import { normalizeProcessingBlock } from '../../../packages/chat-core/src/runtime-transcript-blocks'
import { mergeRuntimeConversationItem } from '../../../packages/chat-core/src/runtime-turn-merge'
import { commandExecutionPayload } from '../../../packages/chat-core/src/command-execution'
import {
  mergeProcessingBlockUpdate,
  settleWorkbenchProcessingBlock,
} from '../../../packages/chat-core/src/workbench-message-reducer'
import {
  appendTextDelta,
  codePointLength,
  finiteNumber,
  hasTextOrigin,
  idValue,
  parseRecord,
  record,
  stringValue,
  timestamp,
  withTextMetadata,
} from './mobileMessageFields'
import type {
  ChatBlockStatus,
  ChatFileChangesSummary,
  ChatNarrativeBlock,
  ChatProcessingBlock,
  ChatSubagentBlock,
} from '@/types/runtime'

// Only the PC projector has already validated the source turn of each nested
// child. Re-parsing its tree as a raw event would stamp every child with the
// owner's turn and timestamp. Never trust a wire block's own subtaskId.
const projectedAgents = new WeakMap<object, ChatSubagentBlock>()

export function projectedAgent(block: ChatSubagentBlock) {
  const row = { ...block }
  projectedAgents.set(row, block)
  return row
}

export function sameNativeSubagent(prior: ChatSubagentBlock, block: ChatSubagentBlock) {
  return (
    !!block.agentThreadId &&
    prior.id === block.id &&
    prior.agentThreadId === block.agentThreadId &&
    prior.subtaskId === block.subtaskId &&
    (!prior.agentId || !block.agentId || prior.agentId === block.agentId)
  )
}

// The executor can omit previously streamed output from a command snapshot.
export function mergeToolSnapshot(
  previous: ChatProcessingBlock | undefined,
  block: ChatProcessingBlock
) {
  if (
    previous?.type !== 'tool' ||
    block.type !== 'tool' ||
    previous.toolName !== block.toolName ||
    previous.parentToolUseId !== block.parentToolUseId ||
    (previous.toolOutput == null &&
      !(isTerminalBlockStatus(previous.status) && commandExecutionPayload(previous)))
  )
    return block
  return mergeRuntimeConversationItem(
    { type: 'block', id: previous.id, block: previous },
    { type: 'block', id: block.id, block },
    false
  ).block as typeof block
}

export function mergeBlock(
  blocks: ChatProcessingBlock[],
  incoming: ChatProcessingBlock,
  index: number
): ChatProcessingBlock[] {
  if (index < 0) return [...blocks, incoming]
  const prior = blocks[index]
  if (incoming.type === 'subagent' && prior?.type === 'subagent') {
    if (sameNativeSubagent(prior, incoming)) {
      if (!incoming.children?.length && prior.children?.length)
        incoming = { ...incoming, children: prior.children }
    } else if (prior.agentThreadId || incoming.agentThreadId) {
      // Flat children still refer to this block ID, even if its owner changed.
      return blocks.flatMap((block, i) =>
        i === index ? incoming : block.parentToolUseId === incoming.id ? [] : block
      )
    }
  }
  return blocks.map((block, blockIndex) => (blockIndex === index ? incoming : block))
}

export function finalizeBlocks(
  blocks: ChatProcessingBlock[] | undefined,
  status: 'done' | 'error',
  blocksById?: ReadonlyMap<string, ChatProcessingBlock>
): ChatProcessingBlock[] | undefined {
  return blocks?.map(block => {
    if (isTerminalBlockStatus(block.status)) return block
    if (block.type === 'tool' && block.toolName === 'conversation_guidance')
      return { ...block, status: 'error', completedAt: Date.now() }
    // Flat native children have their own final events. Even the agent's
    // terminal notification can precede the last child snapshot.
    if (
      status === 'done' &&
      block.parentToolUseId &&
      (block.type === 'text' || block.type === 'thinking' || block.type === 'tool')
    ) {
      const parent = blocksById?.get(block.parentToolUseId)
      if (parent?.type === 'subagent' && parent.agentThreadId) return block
    }
    if (block.type === 'subagent' || block.type === 'tool')
      return settleWorkbenchProcessingBlock(block, status) as typeof block
    return { ...block, status, completedAt: block.completedAt ?? Date.now() }
  })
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

// The executor binds a new child tool to one call and one parent in the
// inline snapshot. Its output update cannot assign a different owner.
export function validChildToolSnapshot(data: Record<string, unknown>) {
  const block = record(data.block)
  if (block.type !== 'tool') return true
  const parent = block.parentToolUseId ?? block.parent_tool_use_id
  const updates = record(data.updates)
  const owner = updates.parentToolUseId ?? updates.parent_tool_use_id
  if (owner != null && owner !== parent) return false
  if (parent == null) return true
  const id = idValue(block.id)
  const call = block.toolUseId ?? block.tool_use_id
  const name = block.toolName ?? block.tool_name
  return (
    typeof parent === 'string' &&
    !!parent &&
    !!id &&
    (call == null || call === id) &&
    typeof name === 'string' &&
    !!name
  )
}

// History may be withdrawn before a row is displayed. Do not build its
// layout just to discover that it cannot own nested output.
const flatHistory = new WeakSet<ChatProcessingBlock[]>()

export function isFlatHistory(blocks: ChatProcessingBlock[]) {
  return flatHistory.has(blocks)
}

export function normalizeBlocks(
  subtaskId: string,
  rawBlocks: unknown,
  fallbackTimestamp: number
): ChatProcessingBlock[] | undefined {
  if (!Array.isArray(rawBlocks)) return undefined
  let nested = false
  const blocks = rawBlocks.flatMap((block, index) => {
    const normalized = normalizeBlock(subtaskId, block, fallbackTimestamp + index)
    if (normalized?.type === 'subagent' && normalized.children?.length) nested = true
    return normalized ? [normalized] : []
  })
  if (blocks.length && !nested) flatHistory.add(blocks)
  return blocks.length ? blocks : undefined
}

export function normalizeBlock(
  subtaskId: string,
  value: unknown,
  fallbackTimestamp: number
): ChatProcessingBlock | null {
  const block = record(value)
  const type = stringValue(block.type)
  if (type === 'subagent') {
    const projected = projectedAgents.get(block)
    if (projected?.subtaskId === subtaskId) return projected
    const normalized = normalizeProcessingBlock(
      subtaskId,
      block,
      0,
      fallbackTimestamp || Date.now()
    )
    return normalized?.type === 'subagent' ? normalized : null
  }
  const id = idValue(block.id) ?? idValue(block.tool_use_id) ?? idValue(block.toolUseId)
  if (!type || !id) return null
  const createdAt = timestamp(
    (block.timestamp ?? block.created_at ?? block.createdAt) as string | number | null | undefined,
    fallbackTimestamp || Date.now()
  )
  const durationMs = finiteNumber(block.durationMs ?? block.duration_ms)
  const explicitCompletedAt = block.completedAt ?? block.completed_at
  const completedAt =
    durationMs !== undefined
      ? createdAt + Math.max(0, durationMs)
      : explicitCompletedAt != null
        ? timestamp(explicitCompletedAt as string | number)
        : undefined
  const status = normalizeBlockStatus(stringValue(block.status))
  const timing = {
    ...(typeof (block.parentToolUseId ?? block.parent_tool_use_id) === 'string' && {
      parentToolUseId: String(block.parentToolUseId ?? block.parent_tool_use_id),
    }),
    status,
    createdAt,
    ...(durationMs !== undefined && { durationMs: Math.max(0, durationMs) }),
    ...(completedAt !== undefined && { completedAt }),
  }
  if (type === 'tool') {
    const toolInput = parseRecord(block.toolInput ?? block.tool_input)
    return {
      id,
      subtaskId,
      type: 'tool',
      toolName: stringValue(block.toolName) ?? stringValue(block.tool_name) ?? 'unknown',
      ...(toolInput && { toolInput }),
      ...((block.toolOutput ?? block.tool_output) !== undefined && {
        toolOutput: block.toolOutput ?? block.tool_output,
      }),
      ...((block.renderPayload ?? block.render_payload) !== undefined && {
        renderPayload: block.renderPayload ?? block.render_payload,
      }),
      ...timing,
    }
  }
  if (type === 'image_generation_call') {
    return {
      id,
      subtaskId,
      type: 'tool',
      toolName: 'image_generation',
      renderPayload: {
        kind: 'image_generation',
        ...(typeof block.result === 'string' && { imageBase64: block.result }),
      },
      ...timing,
    }
  }
  if (type === 'file_changes') {
    const fileChanges = normalizeFileChanges(block.fileChanges ?? block.file_changes)
    if (!fileChanges) return null
    return {
      id,
      subtaskId,
      type: 'file_changes',
      fileChanges,
      ...timing,
    }
  }
  if (['thinking', 'text', 'plan', 'error', 'guidance'].includes(type)) {
    const contentOriginalChars = finiteNumber(
      block.contentOriginalChars ?? block.content_original_chars
    )
    return {
      id,
      subtaskId,
      type: type as 'thinking' | 'text' | 'plan' | 'error' | 'guidance',
      content: stringValue(block.content) ?? stringValue(block.text) ?? '',
      ...(contentOriginalChars !== undefined && { contentOriginalChars }),
      ...timing,
    }
  }
  return null
}

export function normalizeFileChanges(value: unknown): ChatFileChangesSummary | undefined {
  const summary = record(value)
  const rawFiles = Array.isArray(summary.files) ? summary.files : []
  const files = rawFiles.flatMap(rawFile => {
    const file = record(rawFile)
    const path = stringValue(file.path)
    if (!path) return []
    const rawType = stringValue(file.changeType) ?? stringValue(file.change_type)
    const changeType = ['created', 'modified', 'deleted', 'renamed'].includes(rawType ?? '')
      ? (rawType as 'created' | 'modified' | 'deleted' | 'renamed')
      : 'modified'
    return [
      {
        path,
        ...(stringValue(file.oldPath ?? file.old_path) && {
          oldPath: stringValue(file.oldPath ?? file.old_path),
        }),
        changeType,
        additions: finiteNumber(file.additions) ?? 0,
        deletions: finiteNumber(file.deletions) ?? 0,
        binary: file.binary === true,
      },
    ]
  })
  const fileCount = finiteNumber(summary.fileCount ?? summary.file_count) ?? files.length
  const additions = finiteNumber(summary.additions) ?? 0
  const deletions = finiteNumber(summary.deletions) ?? 0
  if (!fileCount && !additions && !deletions && !files.length) return undefined
  return {
    fileCount,
    additions,
    deletions,
    files,
    source: normalizeTurnFileChanges(summary.source ?? value),
  }
}

export interface BlockUpdates {
  content?: string
  contentDelta?: string
  contentOffset?: number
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

// The shared plan reducer keeps a native character count even for complete
// text. Only a continuous append from a full block proves the origin.
const completePlans = new WeakSet<ChatProcessingBlock>()

export function hasFullBlockText(block: ChatNarrativeBlock) {
  return completePlans.has(block) || hasTextOrigin(block)
}

export function applyMobileBlockUpdate(
  block: ChatProcessingBlock,
  updates: BlockUpdates
): ChatProcessingBlock {
  if (block.type === 'subagent') return mergeProcessingBlockUpdate(block, updates) as typeof block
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
    return mergeProcessingBlockUpdate(block, {
      ...timing,
      status,
      ...(updates.toolInput && { toolInput: updates.toolInput }),
      ...(updates.toolOutput !== undefined && { toolOutput: updates.toolOutput }),
      toolOutputDelta: updates.toolOutputDelta,
      ...(updates.renderPayload !== undefined && { renderPayload: updates.renderPayload }),
    }) as typeof block
  }
  if (block.type === 'file_changes') {
    return {
      ...block,
      ...timing,
      status,
      ...(updates.fileChanges && { fileChanges: updates.fileChanges }),
    }
  }
  // Only full parent text can be indexed by native character offsets. Truncated
  // snapshots retain the shared reducer's original count instead of using the preview.
  if (
    block.type === 'text' &&
    !block.parentToolUseId &&
    !updates.parentToolUseId &&
    updates.content === undefined &&
    hasTextOrigin(block)
  ) {
    const text = appendTextDelta(
      block,
      updates.contentDelta ?? '',
      updates.contentOffset,
      'positioned'
    )
    return withTextMetadata(text, { ...timing, status, contentOriginalChars: undefined })
  }
  if (
    updates.contentDelta !== undefined &&
    (block.type === 'thinking' || block.type === 'text' || block.type === 'plan')
  ) {
    const planChars =
      block.type === 'plan' &&
      (block.contentOriginalChars === undefined || completePlans.has(block))
        ? (block.contentOriginalChars ?? codePointLength(block.content))
        : undefined
    const merged = mergeProcessingBlockUpdate(
      { ...block, type: block.type, contentOriginalChars: planChars ?? block.contentOriginalChars },
      { contentDelta: updates.contentDelta, contentOffset: updates.contentOffset }
    )
    const next = { ...merged, ...timing, status } as ChatProcessingBlock
    const offset = updates.contentOffset
    if (
      planChars !== undefined &&
      (offset === undefined || (Number.isSafeInteger(offset) && offset >= 0 && offset <= planChars))
    )
      completePlans.add(next)
    return next
  }
  const next = {
    ...block,
    ...timing,
    status,
    ...(updates.content !== undefined && {
      content: updates.content,
      contentOriginalChars: undefined,
    }),
    ...(updates.contentDelta !== undefined && {
      content: `${block.content}${updates.contentDelta}`,
    }),
  }
  if (block.type === 'plan' && updates.content === undefined && completePlans.has(block))
    completePlans.add(next)
  return next
}
