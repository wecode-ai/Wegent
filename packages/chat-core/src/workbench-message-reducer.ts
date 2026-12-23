// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { commandExecutionPayload, mergeCommandExecutionPayload } from './command-execution'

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
                return limitWorkbenchMessage({
                  ...clearMessageError(message),
                  ...mergeWorkbenchChunkContent(
                    message.content,
                    message.streamTextOffset,
                    message.contentOriginalChars,
                    action.content,
                    action.offset
                  ),
                  status: 'streaming' as const,
                  blocks,
                  streamingThinkingContent: resolveStreamingThinkingContent({
                    previousContent: message.streamingThinkingContent,
                    reasoningChunk: action.reasoningChunk,
                    content: action.content,
                    incomingBlocks: action.blocks,
                    blocks
                  })
                })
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
        })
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
    const previousContentChars =
      nextBlock.contentOriginalChars ?? textCodePointLength(nextBlock.content)
    const merged = mergeWorkbenchChunkContent(
      nextBlock.content,
      previousContentChars,
      previousContentChars,
      contentDelta,
      contentOffset
    )
    nextBlock = {
      ...nextBlock,
      content: merged.content,
      contentOriginalChars: merged.contentOriginalChars
    } as WorkbenchProcessingBlock<TFileChanges>
  }

  if (typeof toolOutputDelta !== 'string' || block.type !== 'tool') {
    return nextBlock
  }

  const nextToolBlock = nextBlock as WorkbenchToolBlock
  const previousOutput = nextToolBlock.toolOutput
  const nextToolOutput = appendToolOutputDelta(previousOutput, toolOutputDelta)
  const previousOutputChars =
    typeof previousOutput === 'string'
      ? textCodePointLength(previousOutput)
      : previousOutput === undefined || previousOutput === null
        ? 0
        : textCodePointLength(String(previousOutput))
  const deltaChars = textCodePointLength(toolOutputDelta)
  const knownOriginalChars =
    nextToolBlock.toolOutputOriginalChars ??
    nextToolBlock.toolOutputOriginalBytes
  const nextOriginalChars =
    knownOriginalChars !== undefined && knownOriginalChars > previousOutputChars
      ? knownOriginalChars + deltaChars
      : previousOutputChars + deltaChars
  return {
    ...nextToolBlock,
    toolOutput: nextToolOutput,
    toolOutputOriginalChars: nextOriginalChars
  }
}

function limitWorkbenchMessage<TAttachment, TFileChanges>(
  message: WorkbenchMessage<TAttachment, TFileChanges>
): WorkbenchMessage<TAttachment, TFileChanges> {
  if (message.role !== 'assistant') {
    return message
  }

  const content = limitTextContent(
    message.content,
    MAX_LIVE_MESSAGE_CONTENT_CHARS,
    message.contentOriginalChars
  )
  const blocks = sortProcessingBlocksByCreatedAt(
    message.blocks?.map(limitWorkbenchProcessingBlock)
  )
  return {
    ...message,
    content: content.text,
    contentTruncated: content.truncated || undefined,
    contentOriginalChars: content.truncated ? content.originalChars : undefined,
    contentLoadRef: content.truncated
      ? messageContentLoadRef(message)
      : undefined,
    blocks
  }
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
    const content = limitTextContent(
      block.content,
      MAX_LIVE_BLOCK_CONTENT_CHARS,
      block.contentOriginalChars
    )
    return {
      ...block,
      content: content.text,
      contentTruncated: content.truncated || undefined,
      contentOriginalChars: content.truncated
        ? content.originalChars
        : undefined,
      contentLoadRef: content.truncated ? blockContentLoadRef(block) : undefined
    }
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
        ? ({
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

  const build = (
    blockId: string,
    ancestors: ReadonlySet<string>
  ): WorkbenchProcessingBlock<TFileChanges> => {
    const block = blockMap.get(blockId)!
    if (block.type !== 'subagent' || ancestors.has(blockId)) return block
    const nextAncestors = new Set(ancestors)
    nextAncestors.add(blockId)
    return {
      ...block,
      children: (childIdsByParent.get(blockId) ?? []).map(childId =>
        build(childId, nextAncestors)
      )
    }
  }

  return blockOrder
    .filter(blockId => {
      const parentId = parentIds.get(blockId)
      return !parentId || blockMap.get(parentId)?.type !== 'subagent'
    })
    .map(blockId => build(blockId, new Set()))
}

export function projectWorkbenchSubagentActivity<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[]
): WorkbenchProcessingBlock<TFileChanges>[] {
  const explicitSubagents = new Map<
    string,
    WorkbenchSubagentBlock<TFileChanges>
  >()
  const waitBlocks: WorkbenchToolBlock[] = []
  const spawnBlocks = new Set<WorkbenchToolBlock>()
  for (const block of blocks) {
    if (block.type === 'subagent') explicitSubagents.set(subagentIdentity(block), block)
    if (block.type !== 'tool') continue
    const name = normalizedCoordinationToolName(block.toolName)
    if (name === 'wait' || name.endsWith('waitagent')) waitBlocks.push(block)
    else if (name.endsWith('spawnagent')) spawnBlocks.add(block)
  }
  if (!explicitSubagents.size && !waitBlocks.length && !spawnBlocks.size) return blocks
  const waits = new Set(waitBlocks)
  const projected: WorkbenchProcessingBlock<TFileChanges>[] = []
  const consumedSubagents = new Set<string>()

  for (const block of blocks) {
    if (block.type === 'subagent') continue
    if (block.type === 'tool' && waits.has(block)) continue
    if (block.type !== 'tool' || !spawnBlocks.has(block)) {
      projected.push(block)
      continue
    }

    const agentId = subagentAgentId(block)
    const identity = agentId ?? block.id
    const explicit = explicitSubagents.get(identity)
    if (explicit) consumedSubagents.add(identity)
    const status = projectedSubagentStatus(block, waitBlocks, agentId)
    projected.push({
      id: explicit?.id ?? `subagent-${identity}`,
      anchorBlockId: block.id,
      subtaskId: block.subtaskId,
      type: 'subagent',
      toolName: block.toolName,
      agentId: explicit?.agentId ?? agentId,
      agentThreadId: explicit?.agentThreadId ?? agentId,
      agentStatus:
        explicit?.agentStatus ??
        (status === 'done'
          ? 'done'
          : status === 'error'
            ? 'interrupted'
            : 'running'),
      description: explicit?.description ?? subagentPrompt(block),
      status: explicit?.status ?? status,
      createdAt: explicit?.createdAt ?? block.createdAt,
      completedAt:
        explicit?.completedAt ??
        (status === 'done' ? block.completedAt : undefined),
      durationMs: explicit?.durationMs,
      title: explicit?.title,
      output: explicit?.output,
      summary: explicit?.summary,
      children: explicit?.children
    })
  }

  for (const block of explicitSubagents.values()) {
    if (!consumedSubagents.has(subagentIdentity(block))) projected.push(block)
  }
  return projected
}

function normalizedCoordinationToolName(toolName: string): string {
  return toolName.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function subagentIdentity<TFileChanges>(
  block: WorkbenchSubagentBlock<TFileChanges>
): string {
  return (
    block.agentThreadId ?? block.agentId ?? block.id.replace(/^subagent-/, '')
  )
}

function subagentPrompt(block: WorkbenchToolBlock): string | undefined {
  for (const key of ['message', 'prompt', 'task']) {
    const value = block.toolInput?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function subagentAgentId(block: WorkbenchToolBlock): string | undefined {
  return findAgentId(block.toolOutput)
}

function findAgentId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    try {
      return findAgentId(JSON.parse(value))
    } catch {
      return undefined
    }
  }
  if (!value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const agentId = findAgentId(item)
      if (agentId) return agentId
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  for (const key of ['agent_id', 'agentId', 'thread_id', 'threadId']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim())
      return candidate.trim()
  }
  for (const candidate of Object.values(record)) {
    const agentId = findAgentId(candidate)
    if (agentId) return agentId
  }
  return undefined
}

function projectedSubagentStatus(
  spawnBlock: WorkbenchToolBlock,
  waitBlocks: WorkbenchToolBlock[],
  agentId: string | undefined
): WorkbenchToolBlockStatus {
  if (spawnBlock.status === 'error') return 'error'
  const matchingWaits = waitBlocks.filter(block => {
    if (!agentId) return true
    const targets = block.toolInput?.targets
    return (
      !Array.isArray(targets) ||
      targets.length === 0 ||
      targets.includes(agentId)
    )
  })
  if (matchingWaits.some(block => block.status === 'error')) return 'error'
  if (matchingWaits.some(block => block.status === 'done')) return 'done'
  return 'streaming'
}

function sortProcessingBlocksByCreatedAt<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined
): WorkbenchProcessingBlock<TFileChanges>[] | undefined {
  if (!blocks) return undefined

  return blocks
    .map((block, index) => ({ block, index }))
    .sort((left, right) => {
      const leftCreatedAt = Number.isFinite(left.block.createdAt)
        ? left.block.createdAt
        : Number.POSITIVE_INFINITY
      const rightCreatedAt = Number.isFinite(right.block.createdAt)
        ? right.block.createdAt
        : Number.POSITIVE_INFINITY
      if (leftCreatedAt === rightCreatedAt) {
        return left.index - right.index
      }
      return leftCreatedAt - rightCreatedAt
    })
    .map(({ block }) => block)
}

function limitToolBlock(block: WorkbenchToolBlock): WorkbenchToolBlock {
  if (typeof block.toolOutput !== 'string') return block

  const output = limitTextContent(
    block.toolOutput,
    MAX_LIVE_TOOL_OUTPUT_CHARS,
    block.toolOutputOriginalChars ?? block.toolOutputOriginalBytes
  )
  return {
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
}

function limitTextContent(
  value: string,
  maxChars: number,
  knownOriginalChars?: number
):
  | { text: string; truncated: false }
  | { text: string; truncated: true; originalChars: number } {
  // UTF-16 length bounds the code-point count without reading the stream text.
  if (value.length <= maxChars && !((knownOriginalChars ?? 0) > maxChars)) {
    return { text: value, truncated: false }
  }
  const currentChars = textCodePointLength(value)
  const originalChars = Math.max(knownOriginalChars ?? currentChars, currentChars)
  if (currentChars > maxChars) {
    return { text: tailTextCodePoints(value, maxChars), truncated: true, originalChars }
  }
  if (originalChars > maxChars) {
    return { text: value, truncated: true, originalChars }
  }
  return { text: value, truncated: false }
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

function appendToolOutputDelta(current: unknown, delta: string): unknown {
  if (
    typeof current === 'string' ||
    typeof current === 'undefined' ||
    current === null
  ) {
    return `${current ?? ''}${delta}`
  }

  return `${String(current)}${delta}`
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
  incomingOffset: number | undefined
): {
  content: string
  streamTextOffset?: number
  contentOriginalChars?: number
} {
  if (!incomingContent) {
    return { content, streamTextOffset, contentOriginalChars }
  }

  const currentOffset =
    streamTextOffset ??
    (content.length === 0 && incomingOffset === 0 ? 0 : undefined)
  if (
    incomingOffset === undefined ||
    currentOffset === undefined ||
    incomingOffset > currentOffset
  ) {
    const incomingLength = textCodePointLength(incomingContent)
    return {
      content: content + incomingContent,
      streamTextOffset:
        incomingOffset === undefined
          ? undefined
          : incomingOffset + incomingLength,
      contentOriginalChars: nextMergedOriginalChars(
        content,
        contentOriginalChars,
        incomingLength,
        incomingOffset,
        incomingLength
      )
    }
  }

  const incomingLength = textCodePointLength(incomingContent)
  if (incomingOffset < currentOffset) {
    const coveredLength = currentOffset - incomingOffset
    if (coveredLength >= incomingLength) {
      return {
        content,
        streamTextOffset: currentOffset,
        contentOriginalChars: nextMergedOriginalChars(
          content,
          contentOriginalChars,
          0,
          incomingOffset,
          incomingLength
        )
      }
    }

    const suffix = sliceTextCodePoints(incomingContent, coveredLength)
    const suffixLength = textCodePointLength(suffix)
    return {
      content: content + suffix,
      streamTextOffset: incomingOffset + incomingLength,
      contentOriginalChars: nextMergedOriginalChars(
        content,
        contentOriginalChars,
        suffixLength,
        incomingOffset,
        incomingLength
      )
    }
  }

  return {
    content: content + incomingContent,
    streamTextOffset: incomingOffset + incomingLength,
    contentOriginalChars: nextMergedOriginalChars(
      content,
      contentOriginalChars,
      incomingLength,
      incomingOffset,
      incomingLength
    )
  }
}

function nextMergedOriginalChars(
  currentContent: string,
  currentOriginalChars: number | undefined,
  appendedChars: number,
  incomingOffset: number | undefined,
  incomingLength: number
): number {
  const knownChars = currentOriginalChars ?? 0
  const visibleChars = knownChars >= currentContent.length ? 0 : textCodePointLength(currentContent)
  const localOriginalChars = (knownChars > visibleChars ? knownChars : visibleChars) + appendedChars
  const offsetOriginalChars =
    incomingOffset === undefined ? 0 : incomingOffset + incomingLength
  return Math.max(localOriginalChars, offsetOriginalChars)
}

function textCodePointLength(value: string): number {
  return /^[\x00-\x7F]*$/.test(value) ? value.length : Array.from(value).length
}

function sliceTextCodePoints(value: string, start: number): string {
  if (start <= 0) return value
  if (/^[\x00-\x7F]*$/.test(value)) return value.slice(start)
  return Array.from(value).slice(start).join('')
}

function tailTextCodePoints(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (/^[\x00-\x7F]*$/.test(value)) return value.slice(-maxChars)
  const chars = Array.from(value)
  return chars.slice(Math.max(0, chars.length - maxChars)).join('')
}

function appendThinkingChunk<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[] | undefined,
  subtaskId: string | undefined,
  chunk?: string
): WorkbenchProcessingBlock<TFileChanges>[] | undefined {
  if (!chunk) return blocks
  if (!subtaskId) return blocks

  const nextBlocks = [...(blocks ?? [])]
  const lastBlock = nextBlocks[nextBlocks.length - 1]
  if (lastBlock?.type === 'thinking' && lastBlock.status === 'streaming') {
    nextBlocks[nextBlocks.length - 1] = {
      ...lastBlock,
      content: lastBlock.content + chunk
    }
    return nextBlocks
  }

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
  const wasActive = previous.status !== 'done' && previous.status !== 'error'
  const isComplete = next.status === 'done' || next.status === 'error'
  if (!wasActive || !isComplete || next.completedAt !== undefined) return next
  return { ...next, completedAt: Date.now() }
}
