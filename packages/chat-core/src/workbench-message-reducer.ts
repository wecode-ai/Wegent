// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { commandExecutionPayload, mergeCommandExecutionPayload } from './command-execution'
import { replaceHistoryRow } from './runtime-history-pages'
import { retainSubagentPath } from './workbench-subagent-activity'
export { projectWorkbenchSubagentActivity } from './workbench-subagent-activity'

export type WorkbenchMessageRole = 'user' | 'assistant' | 'system'
export type WorkbenchMessageStatus = 'pending' | 'streaming' | 'done' | 'failed'
export type WorkbenchRuntimeMessageStatus = WorkbenchMessageStatus | 'cancelled'
export type WorkbenchToolBlockStatus =
  | 'generating_arguments'
  | 'pending'
  | 'streaming'
  | 'done'
  | 'error'

export interface MessageSource {
  source: string
  [key: string]: unknown
}

export interface BaseWorkbenchProcessingBlock {
  id: string
  subtaskId: string
  parentToolUseId?: string
  status: WorkbenchToolBlockStatus
  createdAt: number
  completedAt?: number
  durationMs?: number
  contentTruncated?: boolean
  contentOriginalChars?: number
  contentLoadRef?: WorkbenchContentLoadRef
}

export interface WorkbenchToolBlock extends BaseWorkbenchProcessingBlock {
  type: 'tool'
  /** A message or turn timestamp can order a question but cannot prove it predates closure. */
  createdAtInferred?: true
  toolName: string
  mcpServer?: string
  toolInput?: Record<string, unknown>
  toolOutput?: unknown
  toolOutputTruncated?: boolean
  toolOutputOriginalBytes?: number
  toolOutputOriginalChars?: number
  toolOutputLoadRef?: WorkbenchContentLoadRef
  renderPayload?: unknown
}

export interface WorkbenchThinkingBlock extends BaseWorkbenchProcessingBlock {
  type: 'thinking'
  content: string
}

export interface WorkbenchTextBlock extends BaseWorkbenchProcessingBlock {
  type: 'text'
  content: string
}

export interface WorkbenchPlanBlock extends BaseWorkbenchProcessingBlock {
  type: 'plan'
  content: string
}

export interface WorkbenchSubagentBlock<
  TFileChanges = unknown
> extends BaseWorkbenchProcessingBlock {
  type: 'subagent'
  anchorBlockId?: string
  assignmentIndex?: number
  assignmentGroup?: string
  toolName?: string
  agentType?: string
  agentId?: string
  agentThreadId?: string
  agentPath?: string
  agentStatus?: 'running' | 'done' | 'interrupted'
  title?: string
  description?: string
  output?: string
  summary?: string
  children?: WorkbenchProcessingBlock<TFileChanges>[]
}

export interface WorkbenchFileChangesBlock<
  TFileChanges = unknown
> extends BaseWorkbenchProcessingBlock {
  type: 'file_changes'
  fileChanges: TFileChanges
}

export type WorkbenchProcessingBlock<TFileChanges = unknown> =
  | WorkbenchToolBlock
  | WorkbenchThinkingBlock
  | WorkbenchTextBlock
  | WorkbenchPlanBlock
  | WorkbenchSubagentBlock<TFileChanges>
  | WorkbenchFileChangesBlock<TFileChanges>

export interface WorkbenchMessage<
  TAttachment = unknown,
  TFileChanges = unknown
> {
  id: string
  taskId?: string
  subtaskId?: string
  turnId?: string
  shellType?: string
  questionReplies?: import('./runtime').RuntimeQuestionReply[]
  role: WorkbenchMessageRole
  content: string
  status: WorkbenchMessageStatus
  connectorAuth?: import('./api-types').ConnectorAuthRequest
  error?: string
  errorType?: string
  errorInfo?: import('./api-types').ChatErrorInfo
  attachments?: TAttachment[]
  blocks?: WorkbenchProcessingBlock<TFileChanges>[]
  fileChanges?: TFileChanges
  source?: MessageSource
  runtimeStatus?: WorkbenchRuntimeMessageStatus | null
  completedAt?: string | number | null
  stoppedNotice?: boolean | null
  streamTextOffset?: number
  streamingThinkingContent?: string
  contentTruncated?: boolean
  contentOriginalChars?: number
  contentLoadRef?: WorkbenchContentLoadRef
  createdAt: string
}

export interface WorkbenchContentLoadRef {
  taskId?: string
  messageId?: string
  subtaskId?: string
  blockId?: string
  kind: 'message_content' | 'block_content' | 'tool_output'
}

type ProcessingBlockUpdate = {
  content?: string
  contentDelta?: string
  contentOffset?: number
  toolInput?: Record<string, unknown>
  toolOutput?: unknown
  toolOutputDelta?: string
  toolOutputTruncated?: boolean
  toolOutputOriginalBytes?: number
  renderPayload?: unknown
  fileChanges?: unknown
  output?: string
  summary?: string
  parentToolUseId?: string
  agentStatus?: 'running' | 'done' | 'interrupted'
  status?: WorkbenchToolBlockStatus
  completedAt?: number
  durationMs?: number
}

const MAX_LIVE_MESSAGE_CONTENT_CHARS = 200_000
const MAX_LIVE_BLOCK_CONTENT_CHARS = 120_000
const MAX_LIVE_TOOL_OUTPUT_CHARS = 64 * 1024
const MAX_LIVE_SUBAGENT_CHILDREN = 256

// The original size can include unloaded output. Cache only the visible
// code points, keyed by the immutable snapshot so replay can branch safely.
const visibleContentChars = new WeakMap<object, number>()
const visibleToolOutputChars = new WeakMap<WorkbenchToolBlock, number>()

interface WorkbenchAssistantIdentity {
  messageId?: string
  taskId?: string
  subtaskId?: string
  clientUserMessageId?: string | null
  shellType?: string
  startedAt?: number
}

export type WorkbenchMessageAction<
  TAttachment = unknown,
  TFileChanges = unknown
> =
  | { type: 'reset'; messages: WorkbenchMessage<TAttachment, TFileChanges>[] }
  | {
      type: 'user_added'
      message: WorkbenchMessage<TAttachment, TFileChanges>
      subtaskId?: string
    }
  | ({ type: 'assistant_started' } & WorkbenchAssistantIdentity)
  | ({ type: 'assistant_bound' } & WorkbenchAssistantIdentity)
  | {
      type: 'assistant_chunk'
      messageId?: string
      subtaskId?: string
      itemId?: string
      content: string
      contentMode?: 'delta' | 'snapshot'
      offset?: number
      reasoningChunk?: string
      blocks?: WorkbenchProcessingBlock<TFileChanges>[]
    }
  | { type: 'assistant_items_discarded'; subtaskId: string; itemIds: string[] }
  | {
      type: 'assistant_done'
      connectorAuth?: import('./api-types').ConnectorAuthRequest
      messageId?: string
      subtaskId?: string
      turnId?: string
      itemId?: string
      content?: string
      blocks?: WorkbenchProcessingBlock<TFileChanges>[]
      fileChanges?: TFileChanges
      startedAt?: number
      completedAt?: number
      durationMs?: number
    }
  | {
      type: 'assistant_cancelled'
      messageId?: string
      subtaskId?: string
      content?: string
      startedAt?: number
      durationMs?: number
    }
  | {
      type: 'file_changes_updated'
      subtaskId: string
      fileChanges: TFileChanges
    }
  | {
      type: 'assistant_error'
      connectorAuth?: import('./api-types').ConnectorAuthRequest
      messageId?: string
      itemId?: string
      subtaskId?: string
      error: string
      errorType?: string
      errorInfo?: import('./api-types').ChatErrorInfo
      startedAt?: number
      durationMs?: number
    }
  | {
      type: 'block_created'
      messageId?: string
      subtaskId?: string
      block: WorkbenchProcessingBlock<TFileChanges>
      replaceAssistantTextItemId?: string
    }
  | {
      type: 'block_updated'
      messageId?: string
      subtaskId?: string
      blockId: string
      snapshotBlock?: WorkbenchProcessingBlock<TFileChanges>
      updates: ProcessingBlockUpdate
    }

export function isGenericTaskStatusError(error?: string): boolean {
  return /^Task failed with status:\s*\w+$/i.test(String(error ?? '').trim())
}

export function reduceWorkbenchMessages<
  TAttachment = unknown,
  TFileChanges = unknown
>(
  state: WorkbenchMessage<TAttachment, TFileChanges>[],
  action: WorkbenchMessageAction<TAttachment, TFileChanges>
): WorkbenchMessage<TAttachment, TFileChanges>[] {
  switch (action.type) {
    case 'reset':
      return normalizeUniqueWorkbenchMessages(action.messages).map(
        limitWorkbenchMessage
      )
    case 'user_added':
      return normalizeUniqueWorkbenchMessages([...state, action.message]).map(
        limitWorkbenchMessage
      )
    case 'assistant_bound':
      return state.map(message => {
        if (message.role === 'user' && message.id === action.clientUserMessageId) {
          return { ...message, subtaskId: action.subtaskId, turnId: action.subtaskId }
        }
        return isAssistantMessageForAction(message, action)
          ? {
              ...message,
              taskId: action.taskId ?? message.taskId,
              shellType: action.shellType ?? message.shellType,
            }
          : message
      })
    case 'assistant_started':
      if (
        state.some((message) => isAssistantMessageForAction(message, action))
      ) {
        return state.map((message) =>
          isAssistantMessageForAction(message, action)
            ? limitWorkbenchMessage({
                ...clearMessageError(message),
                taskId: action.taskId ?? message.taskId,
                shellType: action.shellType ?? message.shellType,
                status: 'streaming' as const
              })
            : message
        )
      }
      return [
        ...state,
        limitWorkbenchMessage(
          createAssistantMessage<TAttachment, TFileChanges>({
            messageId: action.messageId,
            taskId: action.taskId,
            subtaskId: action.subtaskId,
            shellType: action.shellType
          })
        )
      ]
    case 'assistant_chunk':
      if (
        !state.some((message) => isAssistantMessageForAction(message, action))
      ) {
        const contentMerge = mergeWorkbenchChunkContent(
          '',
          undefined,
          undefined,
          action.content,
          action.offset
        )
        const message = createAssistantMessage<TAttachment, TFileChanges>({
          messageId: action.messageId,
          subtaskId: action.subtaskId,
          content: contentMerge.content
        })
        const blocks = getChunkBlocks(message, action)
        return [
          ...state,
          limitWorkbenchMessage({
            ...message,
            streamTextOffset: contentMerge.streamTextOffset,
            blocks,
            streamingThinkingContent: resolveStreamingThinkingContent({
              previousContent: message.streamingThinkingContent,
              reasoningChunk: action.reasoningChunk,
              content: action.content,
              incomingBlocks: action.blocks,
              blocks
            })
          })
        ]
      }
      return state.map((message) =>
        isAssistantMessageForAction(message, action)
          ? message.status === 'done'
            ? message
            : (() => {
                const blocks = getChunkBlocks(message, action)
                const merged = mergeWorkbenchChunkContent(
                  message.content,
                  message.streamTextOffset,
                  message.contentOriginalChars,
                  action.content,
                  action.offset,
                  visibleContentChars.get(message)
                )
                return limitWorkbenchMessage({
                  ...clearMessageError(message),
                  content: merged.content,
                  streamTextOffset: merged.streamTextOffset,
                  contentOriginalChars: merged.contentOriginalChars,
                  status: 'streaming' as const,
                  blocks,
                  streamingThinkingContent: resolveStreamingThinkingContent({
                    previousContent: message.streamingThinkingContent,
                    reasoningChunk: action.reasoningChunk,
                    content: action.content,
                    incomingBlocks: action.blocks,
                    blocks
                  })
                }, merged.visibleChars)
              })()
          : message
      )
    case 'assistant_done': {
      const messageIndex = findAssistantMessageIndexForDoneAction(state, action)
      if (messageIndex === null) return state
      if (messageIndex === -1) {
        return [
          ...state,
          limitWorkbenchMessage(
            createAssistantMessage<TAttachment, TFileChanges>({
              messageId: action.messageId,
              subtaskId: action.turnId ?? action.subtaskId,
              turnId: action.turnId,
              content: action.content ?? '',
              status: 'done',
              connectorAuth: action.connectorAuth,
              blocks: finalizeProcessingBlocks(action.blocks, 'done'),
              fileChanges: action.fileChanges
            })
          )
        ]
      }
      return state.map((message, index) =>
        index === messageIndex
          ? limitWorkbenchMessage({
              ...clearMessageError(message),
              connectorAuth: action.connectorAuth,
              subtaskId: action.turnId ?? message.subtaskId,
              turnId: action.turnId ?? message.turnId,
              content: action.content ?? message.content,
              streamTextOffset: undefined,
              // A completed response is authoritative. Do not retain a stream
              // offset or truncation metadata from a superseded partial response.
              ...(action.content !== undefined && {
                contentTruncated: undefined,
                contentOriginalChars: undefined,
                contentLoadRef: undefined
              }),
              status: 'done' as const,
              streamingThinkingContent: undefined,
              blocks: finalizeProcessingBlocks(
                action.blocks ?? message.blocks,
                'done'
              ),
              fileChanges: action.fileChanges ?? message.fileChanges
            })
          : message
      )
    }
    case 'assistant_cancelled': {
      const completedAt = new Date().toISOString()
      const matches = state.some((message) =>
        isAssistantMessageForCancellationAction(message, action)
      )
        ? (message: WorkbenchMessage<TAttachment, TFileChanges>) =>
            isAssistantMessageForCancellationAction(message, action)
        : (message: WorkbenchMessage<TAttachment, TFileChanges>) =>
            message.role === 'assistant' && message.status === 'streaming'
      if (!state.some(matches)) {
        return [
          ...state,
          limitWorkbenchMessage(
            createAssistantMessage<TAttachment, TFileChanges>({
              messageId: action.messageId,
              subtaskId: action.subtaskId,
              content: action.content ?? '',
              status: 'done',
              runtimeStatus: 'cancelled',
              completedAt,
              stoppedNotice: true
            })
          )
        ]
      }
      return state.map((message) =>
        matches(message)
          ? limitWorkbenchMessage({
              ...clearMessageError(message),
              content: action.content ?? message.content,
              ...(action.content !== undefined && {
                contentTruncated: undefined,
                contentOriginalChars: undefined,
                contentLoadRef: undefined
              }),
              status: 'done' as const,
              runtimeStatus: 'cancelled' as const,
              streamingThinkingContent: undefined,
              completedAt,
              stoppedNotice: true,
              blocks: finalizeProcessingBlocks(message.blocks, 'done')
            })
          : message
      )
    }
    case 'file_changes_updated':
      return state.map((message) =>
        isAssistantMessageForSubtask(message, action.subtaskId)
          ? { ...message, fileChanges: action.fileChanges }
          : message
      )
    case 'assistant_error':
      if (
        !state.some((message) => isAssistantMessageForAction(message, action))
      ) {
        return [
          ...state,
          limitWorkbenchMessage(
            createAssistantMessage<TAttachment, TFileChanges>({
              messageId: action.messageId,
              subtaskId: action.subtaskId,
              status: 'failed',
              connectorAuth: action.connectorAuth,
              error: action.error,
              errorType: action.errorType,
              errorInfo: action.errorInfo,
              blocks: finalizeProcessingBlocks(undefined, 'error')
            })
          )
        ]
      }
      return state.map((message) =>
        isAssistantMessageForAction(message, action)
          ? limitWorkbenchMessage({
              ...message,
              status: 'failed' as const,
              connectorAuth: action.connectorAuth,
              streamingThinkingContent: undefined,
              error:
                message.error && isGenericTaskStatusError(action.error)
                  ? message.error
                  : action.error,
              errorType:
                message.error && isGenericTaskStatusError(action.error)
                  ? message.errorType
                  : action.errorType,
              errorInfo:
                message.error && isGenericTaskStatusError(action.error)
                  ? message.errorInfo
                  : action.errorInfo,
              blocks: finalizeProcessingBlocks(message.blocks, 'error')
            })
          : message
      )
    case 'block_created':
      if (
        !state.some((message) => isAssistantMessageForAction(message, action))
      ) {
        const message = createAssistantMessage<TAttachment, TFileChanges>({
          messageId: action.messageId,
          subtaskId: action.subtaskId
        })
        return [
          ...state,
          limitWorkbenchMessage(createBlockCreatedMessage(message, action))
        ]
      }
      return state.map((message) =>
        isAssistantMessageForAction(message, action)
          ? limitWorkbenchMessage(createBlockCreatedMessage(message, action))
          : message
      )
    case 'block_updated': {
      const messages = action.snapshotBlock
        ? reduceWorkbenchMessages(state, {
            type: 'block_created',
            messageId: action.messageId,
            subtaskId: action.subtaskId,
            block: action.snapshotBlock
          })
        : state
      return messages.map((message) => {
        if (!isAssistantMessageForAction(message, action)) return message

        const previousBlock = message.blocks?.find(
          (block) => block.id === action.blockId
        )
        const blocks = (message.blocks ?? []).map((block) =>
          block.id === action.blockId
            ? mergeProcessingBlockUpdate(block, action.updates)
            : block
        )
        return limitWorkbenchMessage({
          ...withActiveStreamState(
            message,
            isActiveBlockStatus(action.updates.status)
          ),
          blocks,
          streamingThinkingContent:
            previousBlock?.type === 'thinking'
              ? getLatestThinkingContent(blocks)
              : previousBlock?.type === 'text' || previousBlock?.type === 'plan'
                ? undefined
                : message.streamingThinkingContent
        }, visibleContentChars.get(message))
      })
    }
    default:
      return state
  }
}

export function mergeProcessingBlockUpdate<TFileChanges>(
  block: WorkbenchProcessingBlock<TFileChanges>,
  updates: ProcessingBlockUpdate
): WorkbenchProcessingBlock<TFileChanges> {
  const { contentDelta, contentOffset, toolOutputDelta, durationMs, ...directUpdates } =
    updates
  let nextBlock = withBlockCompletionTime(block, {
    ...block,
    ...directUpdates,
    ...(typeof directUpdates.content === 'string' && {
      contentOriginalChars: undefined,
      contentTruncated: undefined,
      contentLoadRef: undefined
    }),
    ...(durationMs !== undefined && {
      durationMs: Math.max(0, durationMs),
      completedAt: block.createdAt + Math.max(0, durationMs)
    })
  } as WorkbenchProcessingBlock<TFileChanges>)

  if (
    block.type === 'tool' &&
    nextBlock.type === 'tool' &&
    updates.renderPayload !== undefined
  ) {
    nextBlock = {
      ...nextBlock,
      renderPayload: mergeCommandExecutionPayload(block.renderPayload, updates.renderPayload)
    }
  }

  if (
    typeof contentDelta === 'string' &&
    (nextBlock.type === 'thinking' ||
      nextBlock.type === 'text' ||
      nextBlock.type === 'plan')
  ) {
    const cached = directUpdates.content === undefined ? visibleContentChars.get(block) : undefined
    const visible = cached ?? textCodePointLength(nextBlock.content)
    const previousContentChars = nextBlock.contentOriginalChars ?? visible
    const merged = mergeWorkbenchChunkContent(
      nextBlock.content,
      previousContentChars,
      previousContentChars,
      contentDelta,
      contentOffset,
      visible
    )
    nextBlock = {
      ...nextBlock,
      content: merged.content,
      contentOriginalChars: merged.contentOriginalChars
    } as WorkbenchProcessingBlock<TFileChanges>
    visibleContentChars.set(nextBlock, merged.visibleChars)
  }

  if (block.type !== 'tool' || nextBlock.type !== 'tool') return nextBlock

  const visibleChars =
    'toolOutput' in directUpdates ? undefined : visibleToolOutputChars.get(block)
  if (typeof toolOutputDelta !== 'string') {
    if (visibleChars !== undefined) visibleToolOutputChars.set(nextBlock, visibleChars)
    return nextBlock
  }

  const previousOutput = String(nextBlock.toolOutput ?? '')
  const previousOutputChars = visibleChars ?? textCodePointLength(previousOutput)
  const deltaChars = textCodePointLength(toolOutputDelta)
  const knownOriginalChars =
    nextBlock.toolOutputOriginalChars ?? nextBlock.toolOutputOriginalBytes
  const nextOriginalChars =
    knownOriginalChars !== undefined && knownOriginalChars > previousOutputChars
      ? knownOriginalChars + deltaChars
      : previousOutputChars + deltaChars
  const next = {
    ...nextBlock,
    toolOutput: previousOutput + toolOutputDelta,
    toolOutputOriginalChars: nextOriginalChars
  }
  visibleToolOutputChars.set(next, previousOutputChars + deltaChars)
  return next
}

function limitWorkbenchMessage<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  visibleChars?: number
): WorkbenchMessage<TAttachment, TFileChanges> {
  if (message.role !== 'assistant') {
    return message
  }

  const content = limitTextContent(
    message.content,
    MAX_LIVE_MESSAGE_CONTENT_CHARS,
    message.contentOriginalChars,
    visibleChars ?? visibleContentChars.get(message)
  )
  const blocks = limitOrderedBlocks(message.blocks)
  const limited = {
    ...message,
    content: content.text,
    contentTruncated: content.truncated || undefined,
    contentOriginalChars: content.truncated ? content.originalChars : undefined,
    contentLoadRef: content.truncated
      ? messageContentLoadRef(message)
      : undefined,
    blocks
  }
  if (content.visibleChars !== undefined) visibleContentChars.set(limited, content.visibleChars)
  return limited
}

export function limitWorkbenchProcessingBlock<TFileChanges>(
  block: WorkbenchProcessingBlock<TFileChanges>
): WorkbenchProcessingBlock<TFileChanges> {
  if (block.type === 'tool') {
    return limitToolBlock(block) as WorkbenchProcessingBlock<TFileChanges>
  }
  if (
    block.type === 'thinking' ||
    block.type === 'text' ||
    block.type === 'plan'
  ) {
    if (
      block.content.length <= MAX_LIVE_BLOCK_CONTENT_CHARS &&
      block.contentOriginalChars === undefined &&
      block.contentTruncated === undefined &&
      block.contentLoadRef === undefined
    ) return block
    const content = limitTextContent(
      block.content,
      MAX_LIVE_BLOCK_CONTENT_CHARS,
      block.contentOriginalChars,
      visibleContentChars.get(block)
    )
    const limited = {
      ...block,
      content: content.text,
      contentTruncated: content.truncated || undefined,
      contentOriginalChars: content.truncated
        ? content.originalChars
        : undefined,
      contentLoadRef: content.truncated ? blockContentLoadRef(block) : undefined
    }
    if (content.visibleChars !== undefined) visibleContentChars.set(limited, content.visibleChars)
    return limited
  }
  if (block.type === 'subagent') {
    const title = limitOptionalBlockText(block.title)
    const description = limitOptionalBlockText(block.description)
    const output = limitOptionalBlockText(block.output)
    const summary = limitOptionalBlockText(block.summary)
    const children = block.children?.slice(-MAX_LIVE_SUBAGENT_CHILDREN)
    return {
      ...block,
      title: title.text,
      description: description.text,
      output: output.text,
      summary: summary.text,
      children: children?.map(limitWorkbenchProcessingBlock),
      contentTruncated:
        block.contentTruncated ||
        title.truncated ||
        description.truncated ||
        output.truncated ||
        summary.truncated ||
        children?.length !== block.children?.length ||
        undefined
    }
  }
  return block
}

function limitOptionalBlockText(value?: string): {
  text: string | undefined
  truncated: boolean
} {
  if (value === undefined) return { text: undefined, truncated: false }
  return limitTextContent(value, MAX_LIVE_BLOCK_CONTENT_CHARS)
}

export function nestWorkbenchProcessingBlocks<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[]
): WorkbenchProcessingBlock<TFileChanges>[] {
  const blockMap = new Map<string, WorkbenchProcessingBlock<TFileChanges>>()
  const blockOrder: string[] = []
  const parentIds = new Map<string, string>()

  const collect = (
    block: WorkbenchProcessingBlock<TFileChanges>,
    nestedParentId?: string
  ) => {
    const existing = blockMap.get(block.id)
    const blockWithoutChildren =
      block.type === 'subagent' ? { ...block, children: undefined } : block
    if (!existing) blockOrder.push(block.id)
    blockMap.set(
      block.id,
      existing
        ? retainSubagentPath(existing, {
            ...existing,
            ...blockWithoutChildren
          } as WorkbenchProcessingBlock<TFileChanges>)
        : blockWithoutChildren
    )

    const parentId = block.parentToolUseId ?? nestedParentId
    if (parentId && parentId !== block.id) parentIds.set(block.id, parentId)
    if (block.type === 'subagent') {
      block.children?.forEach(child => collect(child, block.id))
    }
  }

  blocks.forEach(block => collect(block))
  // Without a subagent there are no children to attach. Duplicate IDs still
  // resolve to the merged block at their first insertion position.
  if (!blocks.some(block => block.type === 'subagent'))
    return Array.from(blockMap.values())

  const childIdsByParent = new Map<string, string[]>()
  parentIds.forEach((parentId, childId) => {
    if (blockMap.get(parentId)?.type !== 'subagent') return
    const childIds = childIdsByParent.get(parentId) ?? []
    childIds.push(childId)
    childIdsByParent.set(parentId, childIds)
  })

  const buildSiblings = (
    ids: string[],
    ancestors: ReadonlySet<string>
  ): WorkbenchProcessingBlock<TFileChanges>[] => {
    // Keep sibling identities independent of nested work and later status grouping.
    let assignmentIndex = 0
    let assignmentGroup: string | undefined
    return ids.map(blockId => {
      const block = blockMap.get(blockId)!
      if (block.type !== 'subagent' || ancestors.has(blockId)) return block
      const nextAncestors = new Set(ancestors)
      nextAncestors.add(blockId)
      assignmentGroup ??= block.anchorBlockId ?? block.id
      return {
        ...block,
        assignmentGroup,
        assignmentIndex: assignmentIndex++,
        children: buildSiblings(childIdsByParent.get(blockId) ?? [], nextAncestors)
      }
    })
  }

  const roots = blockOrder.filter(blockId => {
    const parentId = parentIds.get(blockId)
    return !parentId || blockMap.get(parentId)?.type !== 'subagent'
  })
  return buildSiblings(roots, new Set())
}

// Only reducer-owned snapshots have a known sorted, limited prefix. A
// reasoning delta keeps the tail timestamp and cannot reorder earlier tools.
const limitedPrefix = new WeakMap<WorkbenchProcessingBlock[], number>()

function limitOrderedBlocks<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined
): WorkbenchProcessingBlock<TFileChanges>[] | undefined {
  if (!blocks) return undefined
  const prefix = limitedPrefix.get(blocks)
  if (prefix === blocks.length) return blocks
  if (prefix !== undefined) {
    const tail = limitWorkbenchProcessingBlock(blocks[prefix])
    const limited = tail === blocks[prefix] ? blocks : replaceHistoryRow(blocks, prefix, tail)
    limitedPrefix.set(limited, limited.length)
    return limited
  }
  const limited = blocks.map(limitWorkbenchProcessingBlock)
  // Stable sort preserves native order for matching or missing timestamps.
  limited.sort((left, right) =>
    (Number.isFinite(left.createdAt) ? left.createdAt : Infinity) -
    (Number.isFinite(right.createdAt) ? right.createdAt : Infinity)
  )
  limitedPrefix.set(limited, limited.length)
  return limited
}

function limitToolBlock(block: WorkbenchToolBlock): WorkbenchToolBlock {
  if (typeof block.toolOutput !== 'string') return block

  const output = limitTextContent(
    block.toolOutput,
    MAX_LIVE_TOOL_OUTPUT_CHARS,
    block.toolOutputOriginalChars ?? block.toolOutputOriginalBytes,
    visibleToolOutputChars.get(block)
  )
  const limited = {
    ...block,
    toolOutput: output.text,
    toolOutputTruncated:
      output.truncated || block.toolOutputTruncated || undefined,
    toolOutputOriginalBytes: output.truncated
      ? output.originalChars
      : block.toolOutputOriginalBytes,
    toolOutputOriginalChars: output.truncated
      ? output.originalChars
      : block.toolOutputOriginalChars,
    toolOutputLoadRef: output.truncated
      ? toolOutputLoadRef(block)
      : block.toolOutputLoadRef
  }
  if (output.visibleChars !== undefined) {
    visibleToolOutputChars.set(limited, output.visibleChars)
  }
  return limited
}

function limitTextContent(
  value: string,
  maxChars: number,
  knownOriginalChars?: number,
  visibleChars?: number
):
  | { text: string; truncated: false; visibleChars?: number }
  | { text: string; truncated: true; originalChars: number; visibleChars: number } {
  // UTF-16 length bounds the code-point count without reading the stream text.
  if (value.length <= maxChars && !((knownOriginalChars ?? 0) > maxChars)) {
    return { text: value, truncated: false, visibleChars }
  }
  const currentChars = visibleChars ?? textCodePointLength(value)
  const originalChars = Math.max(knownOriginalChars ?? currentChars, currentChars)
  if (currentChars > maxChars) {
    return {
      text: tailTextCodePoints(value, maxChars, currentChars),
      truncated: true,
      originalChars,
      visibleChars: maxChars
    }
  }
  if (originalChars > maxChars) {
    return { text: value, truncated: true, originalChars, visibleChars: currentChars }
  }
  return { text: value, truncated: false, visibleChars: currentChars }
}

function messageContentLoadRef<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>
): WorkbenchContentLoadRef {
  return {
    taskId: message.taskId,
    messageId: message.id,
    subtaskId: message.subtaskId,
    kind: 'message_content'
  }
}

function blockContentLoadRef(
  block: BaseWorkbenchProcessingBlock
): WorkbenchContentLoadRef {
  return {
    subtaskId: block.subtaskId,
    blockId: block.id,
    kind: 'block_content'
  }
}

function toolOutputLoadRef(block: WorkbenchToolBlock): WorkbenchContentLoadRef {
  return {
    subtaskId: block.subtaskId,
    blockId: block.id,
    kind: 'tool_output'
  }
}

function normalizeUniqueWorkbenchMessages<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[]
): WorkbenchMessage<TAttachment, TFileChanges>[] {
  const normalized: WorkbenchMessage<TAttachment, TFileChanges>[] = []
  const indexes = new Map<string, number>()

  for (const message of messages) {
    const index = indexes.get(message.id)
    if (index === undefined) {
      indexes.set(message.id, normalized.length)
      normalized.push(message)
      continue
    }

    console.warn('[Wework] Duplicate workbench message id merged', {
      messageId: message.id,
      role: message.role,
      subtaskId: message.subtaskId ?? null,
      existingRole: normalized[index].role,
      existingSubtaskId: normalized[index].subtaskId ?? null
    })
    normalized[index] = mergeDuplicateWorkbenchMessage(
      normalized[index],
      message
    )
  }

  return normalized
}

function mergeDuplicateWorkbenchMessage<TAttachment, TFileChanges>(
  current: WorkbenchMessage<TAttachment, TFileChanges>,
  incoming: WorkbenchMessage<TAttachment, TFileChanges>
): WorkbenchMessage<TAttachment, TFileChanges> {
  return {
    ...current,
    ...incoming,
    taskId: incoming.taskId ?? current.taskId,
    subtaskId: incoming.subtaskId ?? current.subtaskId,
    shellType: incoming.shellType ?? current.shellType,
    content: mergeMessageContent(current.content, incoming.content),
    attachments: incoming.attachments ?? current.attachments,
    blocks: mergeMessageBlocks(current.blocks, incoming.blocks),
    fileChanges: incoming.fileChanges ?? current.fileChanges,
    source: incoming.source ?? current.source,
    runtimeStatus: incoming.runtimeStatus ?? current.runtimeStatus,
    completedAt: incoming.completedAt ?? current.completedAt,
    stoppedNotice: incoming.stoppedNotice ?? current.stoppedNotice,
    createdAt: current.createdAt || incoming.createdAt
  }
}

function mergeMessageContent(current: string, incoming: string): string {
  if (!incoming) return current
  if (!current) return incoming
  if (current === incoming) return current
  if (incoming.startsWith(current)) return incoming
  if (current.startsWith(incoming)) return current
  return `${current}${incoming}`
}

function mergeMessageBlocks<TFileChanges>(
  current: WorkbenchProcessingBlock<TFileChanges>[] | undefined,
  incoming: WorkbenchProcessingBlock<TFileChanges>[] | undefined
): WorkbenchProcessingBlock<TFileChanges>[] | undefined {
  if (!incoming) return current
  return incoming.reduce(mergeProcessingBlock, current ?? [])
}

function isAssistantMessageForAction<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  action: { messageId?: string; subtaskId?: string }
): boolean {
  if (message.role !== 'assistant') return false
  if (action.messageId) return message.id === action.messageId
  return (
    typeof action.subtaskId === 'string' &&
    message.subtaskId === action.subtaskId
  )
}

function findAssistantMessageIndexForDoneAction<TAttachment, TFileChanges>(
  messages: WorkbenchMessage<TAttachment, TFileChanges>[],
  action: { messageId?: string; subtaskId?: string; turnId?: string }
): number | null {
  if (action.messageId) {
    return messages.findIndex(
      message =>
        message.role === 'assistant' && message.id === action.messageId
    )
  }
  for (const identity of [action.subtaskId, action.turnId]) {
    if (typeof identity !== 'string') continue
    const candidates = messages.flatMap((message, index) =>
      message.role === 'assistant' && message.subtaskId === identity
        ? [{ index, message }]
        : []
    )
    if (candidates.length === 1) return candidates[0].index
    if (candidates.length > 1) {
      const unsettled = candidates.filter(
        candidate => candidate.message.status !== 'done'
      )
      return unsettled.length === 1 ? unsettled[0].index : null
    }
  }
  return -1
}

function isAssistantMessageForCancellationAction<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  action: { messageId?: string; subtaskId?: string }
): boolean {
  if (message.role !== 'assistant') return false
  if (
    typeof action.subtaskId === 'string' &&
    message.subtaskId === action.subtaskId
  )
    return true
  return Boolean(action.messageId && message.id === action.messageId)
}

function isAssistantMessageForSubtask<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  subtaskId: string
): boolean {
  return message.role === 'assistant' && message.subtaskId === subtaskId
}

function createAssistantMessage<TAttachment, TFileChanges>({
  messageId,
  taskId,
  subtaskId,
  turnId,
  shellType,
  content = '',
  status = 'streaming',
  blocks = [],
  fileChanges,
  connectorAuth,
  error,
  errorType,
  errorInfo,
  runtimeStatus,
  completedAt,
  stoppedNotice
}: {
  messageId?: string
  taskId?: string
  subtaskId?: string
  turnId?: string
  shellType?: string
  content?: string
  status?: WorkbenchMessageStatus
  blocks?: WorkbenchProcessingBlock<TFileChanges>[]
  fileChanges?: TFileChanges
  connectorAuth?: import('./api-types').ConnectorAuthRequest
  error?: string
  errorType?: string
  errorInfo?: import('./api-types').ChatErrorInfo
  runtimeStatus?: WorkbenchRuntimeMessageStatus | null
  completedAt?: string | number | null
  stoppedNotice?: boolean | null
}): WorkbenchMessage<TAttachment, TFileChanges> {
  return {
    id: messageId ?? `assistant-${subtaskId ?? Date.now()}`,
    taskId,
    subtaskId,
    turnId,
    shellType,
    role: 'assistant',
    content,
    status,
    blocks,
    fileChanges,
    connectorAuth,
    error,
    errorType,
    errorInfo,
    runtimeStatus,
    completedAt,
    stoppedNotice,
    createdAt: new Date().toISOString()
  }
}

function clearMessageError<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>
): WorkbenchMessage<TAttachment, TFileChanges> {
  if (!message.error && !message.errorType && !message.errorInfo) return message

  const {
    error: _error,
    errorType: _errorType,
    errorInfo: _errorInfo,
    ...messageWithoutError
  } = message
  return messageWithoutError
}

function withActiveStreamState<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  isActive: boolean
): WorkbenchMessage<TAttachment, TFileChanges> {
  if (!isActive) return message

  return {
    ...clearMessageError(message),
    status: 'streaming'
  }
}

function isActiveBlockStatus(status?: WorkbenchToolBlockStatus): boolean {
  return (
    status === 'generating_arguments' ||
    status === 'pending' ||
    status === 'streaming'
  )
}

function createBlockCreatedMessage<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  action: Extract<
    WorkbenchMessageAction<TAttachment, TFileChanges>,
    { type: 'block_created' }
  >
): WorkbenchMessage<TAttachment, TFileChanges> {
  const subtaskId = action.subtaskId ?? message.subtaskId
  const movesPendingContent = shouldMovePendingContentBeforeBlock(
    message,
    action.block
  )
  const activeMessage = withActiveStreamState(
    message,
    isActiveBlockStatus(action.block.status)
  )
  const blocks = mergeProcessingBlock(
    subtaskId
      ? getBlocksBeforeIncomingBlock(message, subtaskId, action.block)
      : (message.blocks ?? []),
    action.block
  )
  return {
    ...activeMessage,
    content: movesPendingContent ? '' : message.content,
    ...(movesPendingContent && {
      streamTextOffset: undefined,
      contentTruncated: undefined,
      contentOriginalChars: undefined,
      contentLoadRef: undefined
    }),
    blocks,
    streamingThinkingContent:
      action.block.type === 'thinking' || action.block.type === 'tool'
        ? getLatestThinkingContent(blocks)
        : action.block.type === 'text' || action.block.type === 'plan'
          ? undefined
          : message.streamingThinkingContent
  }
}

export function normalizeWorkbenchBlockStatus(
  status?: string
): WorkbenchToolBlockStatus {
  const normalizedStatus = status
    ?.trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')

  switch (normalizedStatus) {
    case 'generating_arguments':
    case 'pending':
    case 'streaming':
    case 'done':
    case 'error':
      return normalizedStatus
    case 'completed':
    case 'complete':
    case 'succeeded':
    case 'success':
      return 'done'
    case 'failed':
    case 'failure':
      return 'error'
    case 'running':
    case 'in_progress':
    case 'inprogress':
    default:
      return 'pending'
  }
}

function getChunkBlocks<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  action: Extract<
    WorkbenchMessageAction<TAttachment, TFileChanges>,
    { type: 'assistant_chunk' }
  >
) {
  const withReasoning = appendThinkingChunk(
    message.blocks,
    action.subtaskId ?? message.subtaskId,
    action.reasoningChunk
  )

  if (!action.blocks) return withReasoning
  return action.blocks.reduce(mergeProcessingBlock, withReasoning ?? [])
}

export function resolveStreamingThinkingContent<TFileChanges>({
  previousContent,
  reasoningChunk,
  content,
  incomingBlocks,
  blocks
}: {
  previousContent?: string
  reasoningChunk?: string
  content?: string
  incomingBlocks?: WorkbenchProcessingBlock<TFileChanges>[]
  blocks?: WorkbenchProcessingBlock<TFileChanges>[]
}, latestThinkingContent = () => getLatestThinkingContent(blocks)): string | undefined {
  if (reasoningChunk) return latestThinkingContent()
  if (content) return undefined
  if (incomingBlocks?.some(block => block.type === 'tool')) {
    return latestThinkingContent()
  }
  return previousContent
}

export function getLatestThinkingContent<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined
): string | undefined {
  if (!blocks?.length) return undefined

  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (block?.type === 'thinking' && block.content.trim()) return block.content
  }

  return undefined
}

function mergeWorkbenchChunkContent(
  content: string,
  streamTextOffset: number | undefined,
  contentOriginalChars: number | undefined,
  incomingContent: string,
  incomingOffset: number | undefined,
  visibleChars = textCodePointLength(content)
) {
  if (!incomingContent) return { content, streamTextOffset, contentOriginalChars, visibleChars }

  const length = textCodePointLength(incomingContent)
  // Match slice's integer conversion even for a fractional protocol offset.
  const covered =
    incomingOffset === undefined || streamTextOffset === undefined
      ? 0
      : Math.trunc(streamTextOffset - incomingOffset)
  const overlap = covered > 0 ? Math.min(length, covered) : 0
  const suffix =
    overlap === length ? '' : overlap ? dropCodePoints(incomingContent, overlap) : incomingContent
  const end = incomingOffset === undefined ? undefined : incomingOffset + length
  // A split UTF-16 pair becomes one visible character once its low surrogate arrives.
  const joinedPair = /^[\uDC00-\uDFFF]/.test(suffix) && /[\uD800-\uDBFF]$/.test(content)
  const appended = length - overlap - Number(joinedPair)
  return {
    content: content + suffix,
    streamTextOffset: overlap === length ? streamTextOffset : end,
    contentOriginalChars: Math.max((contentOriginalChars ?? visibleChars) + appended, end ?? 0),
    visibleChars: visibleChars + appended
  }
}

function textCodePointLength(value: string): number {
  if (!/[\uD800-\uDBFF]/.test(value)) return value.length
  let count = 0
  for (let index = 0; index < value.length; count++) {
    index += value.codePointAt(index)! > 0xffff ? 2 : 1
  }
  return count
}

function dropCodePoints(value: string, count: number): string {
  let start = 0
  for (let skip = count; skip > 0; skip--) {
    start += value.codePointAt(start)! > 0xffff ? 2 : 1
  }
  return value.slice(start)
}

function tailTextCodePoints(value: string, maxChars: number, currentChars: number): string {
  if (maxChars <= 0) return ''
  if (currentChars === value.length) return value.slice(-maxChars)
  // A full preview drops only the newly appended number of code points.
  return dropCodePoints(value, currentChars - maxChars)
}

export function appendThinkingDelta(
  block: WorkbenchThinkingBlock,
  chunk: string
): WorkbenchThinkingBlock {
  if (
    block.contentOriginalChars === undefined &&
    block.content.length + chunk.length <= MAX_LIVE_BLOCK_CONTENT_CHARS
  )
    return { ...block, content: block.content + chunk, status: 'streaming' }
  const merged = mergeWorkbenchChunkContent(
    block.content,
    undefined,
    block.contentOriginalChars,
    chunk,
    undefined,
    visibleContentChars.get(block)
  )
  const next: WorkbenchThinkingBlock = {
    ...block,
    content: merged.content,
    contentOriginalChars: merged.contentOriginalChars,
    status: 'streaming'
  }
  visibleContentChars.set(next, merged.visibleChars)
  return next
}

function appendThinkingChunk<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined,
  subtaskId: string | undefined,
  chunk?: string
): WorkbenchProcessingBlock<TFileChanges>[] | undefined {
  if (!chunk) return blocks
  if (!subtaskId) return blocks

  const lastBlock = blocks?.at(-1)
  if (blocks && lastBlock?.type === 'thinking' && lastBlock.status === 'streaming') {
    const next = replaceHistoryRow(blocks, blocks.length - 1, appendThinkingDelta(lastBlock, chunk))
    if (limitedPrefix.get(blocks) === blocks.length) limitedPrefix.set(next, next.length - 1)
    return next
  }

  const nextBlocks = blocks ?? []
  const thinkingCount = nextBlocks.filter(
    (block) => block.type === 'thinking'
  ).length
  return [
    ...nextBlocks,
    {
      id: `thinking-${subtaskId}-${thinkingCount + 1}`,
      subtaskId,
      type: 'thinking',
      content: chunk,
      status: 'streaming',
      createdAt: Date.now()
    }
  ]
}

function getBlocksBeforeIncomingBlock<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  subtaskId: string,
  incomingBlock: WorkbenchProcessingBlock<TFileChanges>
): WorkbenchProcessingBlock<TFileChanges>[] {
  const finalizedBlocks = finalizeOpenNarrativeBlocks(
    message.blocks,
    incomingBlock.createdAt
  )
  if (!shouldMovePendingContentBeforeBlock(message, incomingBlock))
    return finalizedBlocks

  return [
    ...finalizedBlocks,
    {
      id: `text-${subtaskId}-${getTextBlockCount(finalizedBlocks) + 1}`,
      subtaskId,
      type: 'text',
      content: message.content,
      status: 'done',
      createdAt: incomingBlock.createdAt
    }
  ]
}

function shouldMovePendingContentBeforeBlock<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>,
  incomingBlock: WorkbenchProcessingBlock<TFileChanges>
): boolean {
  return incomingBlock.type !== 'text' && message.content.trim().length > 0
}

function getTextBlockCount(blocks: WorkbenchProcessingBlock[]): number {
  return blocks.filter((block) => block.type === 'text').length
}

function finalizeOpenNarrativeBlocks<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined,
  nextBlockCreatedAt: number
): WorkbenchProcessingBlock<TFileChanges>[] {
  return (blocks ?? []).map((block) => {
    if (
      (block.type === 'thinking' ||
        block.type === 'text' ||
        block.type === 'plan') &&
      block.status === 'streaming'
    ) {
      return {
        ...block,
        status: 'done' as const,
        createdAt: Math.min(block.createdAt, nextBlockCreatedAt),
        completedAt: block.completedAt ?? Date.now()
      }
    }

    return block
  })
}

function finalizeBlocks<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined,
  finalStatus?: Extract<WorkbenchToolBlockStatus, 'done' | 'error'>
): WorkbenchProcessingBlock<TFileChanges>[] {
  return (blocks ?? []).map((block) => {
    if (block.type === 'thinking' && block.status === 'streaming') {
      return { ...block, status: 'done' as const }
    }

    if (!finalStatus || block.status === 'done' || block.status === 'error') {
      return block
    }

    return settleWorkbenchProcessingBlock(block, finalStatus)
  })
}

export function settleWorkbenchProcessingBlock<TFileChanges>(
  block: WorkbenchProcessingBlock<TFileChanges>,
  finalStatus: 'done' | 'error' = 'done'
): WorkbenchProcessingBlock<TFileChanges> {
  if (block.status === 'done' || block.status === 'error') return block

  // Native child threads complete independently of their initiating turn.
  if (block.type === 'subagent' && block.agentThreadId) return block

  // A turn completing does not prove that its terminal process has exited.
  if (commandExecutionPayload(block)?.status === 'inProgress') return block

  // Only the compaction completion event proves that context was compacted.
  return withBlockCompletionTime(block, {
    ...block,
    status:
      block.type === 'tool' && block.toolName === 'context_compaction'
        ? 'error'
        : finalStatus
  })
}

function finalizeProcessingBlocks<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined,
  finalStatus: Extract<WorkbenchToolBlockStatus, 'done' | 'error'> = 'done'
): WorkbenchProcessingBlock<TFileChanges>[] | undefined {
  if (!blocks) return undefined
  return finalizeBlocks(blocks, finalStatus)
}

function mergeProcessingBlock<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[],
  incomingBlock: WorkbenchProcessingBlock<TFileChanges>
): WorkbenchProcessingBlock<TFileChanges>[] {
  const index = blocks.findIndex((block) => block.id === incomingBlock.id)
  if (index === -1) return [...blocks, incomingBlock]

  const nextBlocks = [...blocks]
  nextBlocks[index] = withBlockCompletionTime(nextBlocks[index], {
    ...nextBlocks[index],
    ...incomingBlock
  } as WorkbenchProcessingBlock<TFileChanges>)
  return nextBlocks
}

function withBlockCompletionTime<TFileChanges>(
  previous: WorkbenchProcessingBlock<TFileChanges>,
  next: WorkbenchProcessingBlock<TFileChanges>
): WorkbenchProcessingBlock<TFileChanges> {
  if (next.type === 'subagent') next = retainSubagentPath(previous, next)
  const wasActive = previous.status !== 'done' && previous.status !== 'error'
  const isComplete = next.status === 'done' || next.status === 'error'
  if (!wasActive || !isComplete || next.completedAt !== undefined) return next
  return { ...next, completedAt: Date.now() }
}
