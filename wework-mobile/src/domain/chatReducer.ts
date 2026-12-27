import { userMessageIndex, userMessageIndices } from './editableGuidance'
import type { JoinedReply } from './runtimeTranscript'
import { withoutSupersededChildren } from './transcriptChildren'
import {
  appendStreamBlock,
  blockPosition,
  replaceBlockContents,
  rootProcessingBlocks,
  sameBlockLayout,
  settleRootTool,
  thinkingAfterBlock,
  updateNestedChild,
} from './mobileSubagents'
import { changedStreamIndex, retainMessageOrder } from './transcriptRows'
import {
  appendDisplayBlock,
  displayItems,
  displayOrder,
  upsertDisplayItem,
  withDisplayItems,
  type DisplayItem,
} from './mobileDisplayItems'
import { applyGuidanceEvent, projectMobileGuidance } from './mobileGuidance'
import {
  appendTextDelta,
  codePointLength,
  streamTextLength,
  textDeltaTarget,
  transcriptEventIdentity,
  parseRecord,
  record,
  stringValue,
  idValue,
  finiteNumber,
  timestamp,
} from './mobileMessageFields'
import { fileChangesFromBlocks } from './mobileFileChanges'
import type {
  ChatMessage,
  ChatProcessingBlock,
  RuntimeTranscriptMessage,
  RequestUserInputResponse,
} from '@/types/runtime'
import {
  applyMobileUserInputResponse,
  isRequestUserInputBlock,
  type MobileInputSettlement,
  pendingMobileUserInput,
  retainPendingMobileUserInput,
  reconcileMobileSnapshot,
  resolveMobileUserInput,
  settleMobileUserInput,
} from './requestUserInput'

import { visibleRuntimeUserMessage } from './runtimeUserMessage'
import { completedContent } from '../../../packages/chat-core/src/response-api-decoder'
import { resolveCompletedAssistantItemId } from '../../../packages/chat-core/src/runtime-turn-updates'
import {
  acceptsChildCreation,
  acceptsNativeBlockEvent,
  bindStreamUser,
  completeReceiptAttachments,
  reconcileRetryOutput,
  withdrawOutput,
  streamOutputChunk,
  insertStreamUser,
  withUploadPreviews,
  mergeLatestMessages,
  nativeSubagentBlock,
  nativeSubagentStatusTarget,
  uniqueMessages,
  updateStreamAssistant as updateAssistant,
  type CommandExits,
  type InterruptedRow,
  type SplitReply,
  type StreamIdentity,
} from './mobileMessageOrdering'
import {
  applyMobileBlockUpdate,
  type BlockUpdates,
  finalizeBlocks,
  isActiveStatus,
  isTerminalBlockStatus,
  mergeToolSnapshot,
  normalizeBlock,
  normalizeBlocks,
  normalizeBlockStatus,
  normalizeFileChanges,
  sameNativeSubagent,
} from './mobileProcessingBlocks'

export interface RuntimeStreamEvent {
  name: string
  payload: Record<string, unknown>
}

export type ChatAction =
  | { type: 'follow-up'; message: ChatMessage; correction?: boolean }
  | { type: 'replace'; messages: RuntimeTranscriptMessage[] }
  | {
      type: 'prepend'
      messages: RuntimeTranscriptMessage[]
      boundary?: JoinedReply
      superseded?: ReadonlySet<string>
    }
  | {
      type: 'merge-latest'
      historyPrefix?: number
      messages: RuntimeTranscriptMessage[]
      superseded?: ReadonlySet<string>
      splitReply?: SplitReply
      commandExits?: CommandExits
      beforeLive?: boolean
      running?: boolean
      recovery?: ReadonlyMap<ChatMessage, InterruptedRow>
    }
  | ({ type: 'optimistic-user' } & Pick<
      ChatMessage,
      'id' | 'content' | 'createdAt' | 'attachments' | 'questionReplies'
    >)
  | { type: 'stream'; event: RuntimeStreamEvent }
  | { type: 'fail'; id: string; error: string }
  | { type: 'user-delivered'; id: string }
  | { type: 'user-input-response'; response: RequestUserInputResponse }
  | { type: 'user-input-cancelled'; key: string }

function sameUserInput(before: ChatMessage, after: ChatMessage) {
  if (before.status !== after.status) return false
  if (before.blocks === after.blocks || sameBlockLayout(before.blocks, after.blocks, 'inputs'))
    return true
  const changed = (a: ChatMessage, b: ChatMessage) =>
    a.blocks?.some(
      (block, index) =>
        block !== b.blocks?.[index] && block.type === 'tool' && isRequestUserInputBlock(block)
    )
  return !changed(before, after) && !changed(after, before)
}

export function chatReducer(
  state: ChatMessage[],
  action: ChatAction,
  settledInputs?: ReadonlyMap<string, MobileInputSettlement>
): ChatMessage[] {
  if (action.type === 'follow-up' && !action.correction && action.message.attachments?.length) {
    const enriched = completeReceiptAttachments(state, action.message)
    if (enriched !== state) return enriched
  }
  if (
    (action.type === 'stream' && action.event.name === 'response.guidance.applied') ||
    (action.type === 'follow-up' && action.message.runtimeGuidance && !action.correction)
  ) {
    const next =
      action.type === 'stream'
        ? applyGuidanceEvent(state, action.event.payload)
        : projectMobileGuidance(state, action.message)
    if (next === state) return state
    const users = userMessageIndices.get(state)
    const appended = next[state.length]
    // A late turn ID may insert a segment before another steer, shifting its position.
    const newUser = appended?.role === 'user' && users?.position(appended.id) === undefined
    if (
      users &&
      (next.length === state.length || newUser) &&
      pendingMobileUserInput(state).size === 0
    ) {
      retainPendingMobileUserInput(state, next)
      if (newUser) {
        userMessageIndices.set(next, users.appendGuidance(appended.id, state.length))
      }
      return next
    }
    return resolveMobileUserInput(next)
  }
  if (action.type === 'stream') {
    if (action.event.name === 'response.output_text.discarded') {
      const chunk = streamOutputChunk(action.event.name, action.event.payload)
      return chunk?.subtaskId && chunk.discardedItemIds?.length
        ? reconcileRetryOutput(state, chunk.subtaskId, withdrawOutput(chunk.discardedItemIds))
        : state
    }
    const identity = streamIdentity(state, action.event)
    if (!identity) return state
    const bound = bindStreamUser(state, identity)
    const next = applyRuntimeEvent(bound, action.event, identity)
    if (next === state) return state
    const index = changedStreamIndex(next)
    if (bound === state && index !== undefined && sameUserInput(state[index]!, next[index]!)) {
      retainPendingMobileUserInput(state, next)
      return next
    }
    // A binding may move the user. Subsequent projection updates existing
    // rows or inserts an assistant, never reorders the bound snapshot.
    return retainMessageOrder(
      bound,
      resolveMobileUserInput(reconcileMobileSnapshot(state, next, settledInputs))
    )
  }
  const reduced = reduceChat(state, action)
  if (reduced === state) return state
  const removed =
    action.type === 'prepend' || action.type === 'merge-latest' ? action.superseded : undefined
  const reconciled = reconcileMobileSnapshot(
    state,
    reduced,
    settledInputs,
    removed?.size
      ? (block, index, source) => withoutSupersededChildren(block, index, source, removed)
      : undefined,
    action.type === 'merge-latest' ? action.historyPrefix : undefined
  )
  const next = resolveMobileUserInput(reconciled)
  return action.type === 'user-input-response' || action.type === 'user-input-cancelled'
    ? retainMessageOrder(state, next)
    : next
}

function reduceChat(
  state: ChatMessage[],
  action: Exclude<ChatAction, { type: 'stream' }>
): ChatMessage[] {
  switch (action.type) {
    case 'follow-up': {
      const index = userMessageIndex(state).position(action.message.id)
      if (index === undefined)
        return action.correction
          ? state
          : insertStreamUser(state, { ...action.message, pendingDelivery: false })
      if (!action.correction) return state
      const next = state.slice()
      next[index] = { ...state[index]!, content: action.message.content }
      return next
    }
    case 'replace':
      return uniqueMessages(transcriptMessages(action.messages))
    case 'prepend':
      return uniqueMessages(transcriptMessages(action.messages), state, action.boundary)
    case 'merge-latest':
      return mergeLatestMessages(state, transcriptMessages(action.messages), action)
    case 'user-delivered': {
      const index = userMessageIndex(state).position(action.id)
      if (index === undefined || !state[index]?.pendingDelivery) return state
      const next = state.slice()
      next[index] = { ...state[index], pendingDelivery: false }
      return next
    }
    case 'user-input-response':
      return applyMobileUserInputResponse(state, action.response)
    case 'user-input-cancelled':
      return settleMobileUserInput(state, action.key)
    case 'optimistic-user': {
      const index = userMessageIndex(state).position(action.id)
      if (index !== undefined) {
        const current = state[index]!
        const user = withUploadPreviews(action, current)
        if (user === current) return state
        const next = state.slice()
        next[index] = user
        return next
      }
      return insertStreamUser(state, {
        id: action.id,
        role: 'user',
        content: visibleRuntimeUserMessage(action.content),
        ...(action.questionReplies && { questionReplies: action.questionReplies }),
        ...(action.attachments && { attachments: action.attachments }),
        status: 'completed',
        pendingDelivery: true,
        createdAt: action.createdAt,
      })
    }
    case 'fail':
      return updateAssistantById(state, action.id, message => ({
        ...message,
        status: 'failed',
        streamingThinkingContent: undefined,
        error: action.error,
      }))
  }
}

function transcriptMessages(messages: RuntimeTranscriptMessage[]): ChatMessage[] {
  return messages
    .filter(message => ['user', 'assistant', 'system'].includes(message.role))
    .map(toChatMessage)
}

function toChatMessage(message: RuntimeTranscriptMessage, index: number): ChatMessage {
  const role = message.role === 'user' ? 'user' : message.role === 'system' ? 'system' : 'assistant'
  const subtaskId = idValue(message.subtaskId)
  const createdAt = timestamp(message.createdAt ?? message.created_at)
  const blocks = subtaskId ? normalizeBlocks(subtaskId, message.blocks, createdAt) : undefined
  const turnId = message.turnId ?? message.turn_id
  const errorType = message.errorType ?? message.error_type
  const fileChanges =
    normalizeFileChanges(message.fileChanges ?? message.file_changes) ??
    fileChangesFromBlocks(blocks)
  return {
    id:
      role === 'user'
        ? (message.clientUserMessageId ?? message.client_user_message_id ?? message.id)
        : message.id || `history-${index}`,
    role,
    ...(message.taskId && { taskId: message.taskId }),
    ...(message.threadId && { threadId: message.threadId }),
    ...(message.sessionOffset !== undefined && { sessionOffset: message.sessionOffset }),
    ...(message.runtimeItemId && { runtimeItemId: message.runtimeItemId }),
    ...(subtaskId && { subtaskId }),
    ...(turnId && { turnId }),
    content:
      role === 'user' ? visibleRuntimeUserMessage(message.content ?? '') : (message.content ?? ''),
    ...(message.attachments && { attachments: message.attachments }),
    runtimeDisplayItems: message.runtimeItems,
    runtimeClientUserMessageId: message.runtimeClientUserMessageId,
    runtimeStatus: message.runtimeStatus,
    stoppedNotice: message.stoppedNotice,
    questionReplies: message.questionReplies,
    runtimeGuidance: message.runtimeGuidance,
    runtimeGuidanceSplitBefore: message.runtimeGuidanceSplitBefore,
    runtimeGuidanceContinuation: message.runtimeGuidanceContinuation,
    durationMs: message.durationMs,
    ...(blocks?.length && { blocks }),
    ...(fileChanges && { fileChanges }),
    status: terminalStatus(message.status),
    createdAt,
    ...((message.completedAt ?? message.completed_at) != null && {
      completedAt: timestamp(message.completedAt ?? message.completed_at),
    }),
    ...(message.error && { error: message.error }),
    ...(errorType && { errorType }),
  }
}

function applyRuntimeEvent(
  state: ChatMessage[],
  event: RuntimeStreamEvent,
  identity: StreamIdentity
): ChatMessage[] {
  const data = eventData(event.payload)

  if (event.name === 'response.created' || event.name === 'response.in_progress') {
    return updateAssistant(state, identity, message => ({
      ...clearError(message),
      status: 'streaming',
    }))
  }

  if (
    event.name === 'response.reasoning_summary_text.delta' ||
    event.name === 'response.reasoning_summary_part.added'
  ) {
    const chunk = reasoningContent(event.name, data)
    if (!chunk) return state
    return updateAssistant(state, identity, message =>
      appendReasoning(message, chunk, eventOffset(event.payload))
    )
  }

  if (event.name === 'response.output_text.delta' || event.name === 'response.refusal.delta') {
    const content = stringValue(data.delta)
    if (!content) return state
    const { itemId, offset, mode } = textDeltaTarget(event.payload, data, identity.subtaskId)
    return updateAssistant(state, identity, message =>
      appendTextItem(message, itemId, content, offset, mode)
    )
  }

  if (event.name === 'response.output_text.done' || event.name === 'response.refusal.done') {
    const content =
      stringValue(data.text) ?? stringValue(data.value) ?? stringValue(data.output_text)
    const itemId = idValue(data.itemId) ?? idValue(data.item_id)
    if (!content || !itemId) return state
    return updateAssistant(state, identity, message =>
      appendTextItem(message, itemId, content, undefined, 'snapshot')
    )
  }

  if (event.name === 'response.block.created') {
    const block = normalizeBlock(identity.subtaskId, data.block, 0)
    const replacesItemId = idValue(data.replacesItemId)
    return block
      ? updateAssistant(
          state,
          {
            ...identity,
            itemId: replacesItemId ?? block.id,
            parentToolUseId: block.parentToolUseId,
          },
          message => createBlock(message, block, replacesItemId)
        )
      : state
  }

  if (event.name === 'response.block.updated') {
    return applyResponseBlockUpdate(state, identity, data)
  }

  if (event.name === 'response.output_item.added') {
    const block = toolBlockFromItem(identity.subtaskId, data)
    return block ? updateAssistant(state, identity, message => createBlock(message, block)) : state
  }

  if (
    event.name === 'response.function_call_arguments.delta' ||
    event.name === 'response.mcp_call_arguments.delta' ||
    event.name === 'response.function_call_arguments.done' ||
    event.name === 'response.mcp_call_arguments.done'
  ) {
    const blockId = callIdFromData(data)
    if (!blockId) return state
    const toolInput = toolInputFrom(data, {})
    return updateAssistant(state, identity, message =>
      updateBlock(message, blockId, {
        ...(Object.keys(toolInput).length && { toolInput }),
        status: event.name.endsWith('.delta') ? 'generating_arguments' : 'pending',
      })
    )
  }

  if (
    event.name === 'response.output_item.done' ||
    event.name === 'response.mcp_call.completed' ||
    event.name === 'response.mcp_call.failed'
  ) {
    return applyToolDone(state, identity, data)
  }

  if (event.name === 'response.completed') {
    const authoritativeContent = completedContent(data)
    const response = record(data.response)
    const rawBlocks = Array.isArray(response.blocks)
      ? response.blocks
      : Array.isArray(data.blocks)
        ? data.blocks
        : undefined
    const blocks = rawBlocks
      ? normalizeBlocks(identity.subtaskId, rawBlocks, Date.now())
      : undefined
    const fileChanges =
      normalizeFileChanges(
        response.file_changes ?? response.fileChanges ?? data.file_changes ?? data.fileChanges
      ) ?? fileChangesFromBlocks(blocks)
    return updateAssistant(state, identity, message => ({
      ...clearError(message),
      ...completeAssistantOutput(message, blocks, authoritativeContent, identity.itemId),
      ...(fileChanges && { fileChanges }),
      status: 'completed',
      streamingThinkingContent: undefined,
      completedAt: Date.now(),
    }))
  }

  if (['response.failed', 'response.incomplete', 'error'].includes(event.name)) {
    return updateAssistant(state, identity, message => ({
      ...message,
      status: 'failed',
      streamingThinkingContent: undefined,
      blocks: finalizeBlocks(message.blocks, 'error'),
      error: streamError(event.payload, data),
      errorType: stringValue(event.payload.type) ?? event.name,
      completedAt: Date.now(),
    }))
  }

  return state
}

function appendReasoning(message: ChatMessage, chunk: string, offset?: number): ChatMessage {
  const source = message.blocks ?? []
  const last = source.at(-1)
  let blocks
  if (last?.type === 'thinking' && last.status === 'streaming' && !last.parentToolUseId) {
    blocks = replaceBlockContents(source, source.length - 1, appendTextDelta(last, chunk, offset))
  } else {
    blocks = [...source]
    blocks.push({
      id: `thinking-${message.subtaskId}-${blocks.filter(block => block.type === 'thinking').length + 1}`,
      subtaskId: message.subtaskId ?? '',
      type: 'thinking',
      content: chunk,
      status: 'streaming',
      createdAt: Date.now(),
    })
  }
  return {
    ...clearError(message),
    blocks,
    streamingThinkingContent: thinkingAfterBlock(message, blocks, blocks.at(-1)!),
    status: 'streaming',
  }
}

function appendTextItem(
  message: ChatMessage,
  itemId: string,
  incoming: string,
  offset: number | undefined,
  mode: 'delta' | 'positioned' | 'snapshot'
): ChatMessage {
  const order = message.runtimeDisplayItems && displayOrder(message.runtimeDisplayItems)
  const representedAsBlock = !order || order.positions.get(itemId)?.block
  const position =
    representedAsBlock && message.blocks ? blockPosition(message.blocks, itemId) : undefined
  const block = position && !position.parent ? message.blocks?.[position.index] : undefined
  if (block?.type === 'text') {
    if (mode === 'snapshot')
      return updateBlock(message, itemId, { content: incoming, status: 'done' })
    const next = appendTextDelta(block, incoming, offset, mode)
    if (next === block) return message
    next.contentOriginalChars = undefined
    const blocks = replaceBlockContents(message.blocks!, position!.index, next)
    return {
      ...clearError(message),
      blocks,
      streamingThinkingContent: thinkingAfterBlock(message, blocks, block),
    }
  }
  const items = displayItems(message)
  const textIndex = (order ?? displayOrder(items)).positions.get(itemId)?.text
  const existing = textIndex === undefined ? undefined : items[textIndex]
  const previous =
    existing?.type === 'assistant_text'
      ? existing
      : { id: itemId, type: 'assistant_text' as const, content: '' }
  const next =
    mode === 'snapshot'
      ? { ...previous, content: incoming }
      : appendTextDelta(previous, incoming, offset, mode)
  if (next === previous) return message
  // Corrections and out-of-order gap fills can change text before the old end.
  const appended =
    mode !== 'snapshot' && (offset === undefined || offset >= streamTextLength(previous))
      ? incoming
      : undefined
  return {
    ...clearError(message),
    ...withDisplayItems(upsertDisplayItem(items, next, itemId, appended)),
    streamingThinkingContent: undefined,
    status: message.status === 'completed' ? message.status : 'streaming',
  }
}

function completeAssistantOutput(
  message: ChatMessage,
  incoming: ChatProcessingBlock[] | undefined,
  content: string | undefined,
  itemId: string | undefined
): Partial<ChatMessage> {
  let items = displayItems(message)
  const blocksById = new Map(message.blocks?.map(block => [block.id, block]))
  if (incoming?.length) {
    const itemsById = new Map(items.map(item => [item.id, item]))
    const newItems: DisplayItem[] = []
    for (const block of incoming) {
      const previous = blocksById.get(block.id)
      const existingItem = itemsById.get(block.id)
      if (
        (previous && isTerminalBlockStatus(previous.status) && isActiveStatus(block.status)) ||
        (existingItem?.type === 'assistant_text' && message.status === 'completed')
      )
        continue
      blocksById.set(block.id, mergeToolSnapshot(previous, block))
      const item = { id: block.id, type: 'block' as const }
      itemsById.set(block.id, item)
      if (!existingItem) newItems.push(item)
    }
    items = items.map(item => itemsById.get(item.id) ?? item)
    const lastReply =
      message.status === 'completed'
        ? items.findLastIndex(item => item.type === 'assistant_text')
        : -1
    items =
      lastReply >= 0
        ? [...items.slice(0, lastReply), ...newItems, ...items.slice(lastReply)]
        : [...items, ...newItems]
  }
  const blocks = message.blocks || blocksById.size ? [...blocksById.values()] : undefined
  if (content?.trim()) {
    const id = resolveCompletedAssistantItemId(items, message.subtaskId, itemId, content, item =>
      item.type === 'block' ? blocksById.get(item.id) : undefined
    )
    if (id) items = upsertDisplayItem(items, { id, type: 'assistant_text', content })
  }
  return {
    ...withDisplayItems(items),
    blocks: finalizeBlocks(blocks, 'done', blocksById),
  }
}

function createBlock(
  message: ChatMessage,
  incoming: ChatProcessingBlock,
  replacesItemId?: string
): ChatMessage {
  if (!acceptsChildCreation(message, incoming, replacesItemId)) return message
  const items = displayItems(message)
  const order = displayOrder(items)
  const slot = order.positions.get(incoming.id)
  const source = message.blocks ?? []
  const appended =
    (incoming.type === 'tool' || incoming.type === 'text' || incoming.type === 'thinking') &&
    !slot &&
    !replacesItemId &&
    message.runtimeStatus !== 'cancelled' &&
    (message.status === 'pending' ||
      message.status === 'streaming' ||
      (message.status === 'completed' && incoming.parentToolUseId))
      ? appendStreamBlock(source, incoming)
      : undefined
  const index = appended ? -1 : source.findIndex(block => block.id === incoming.id)
  const existing = source[index]
  if (
    !replacesItemId &&
    slot &&
    items[slot.first]?.type === 'assistant_text' &&
    message.status === 'completed'
  ) {
    return message
  }
  if (existing && isTerminalBlockStatus(existing.status) && isActiveStatus(incoming.status)) {
    return message
  }
  // History may already include later process text or plan deltas. A truncated
  // snapshot retains the original code point offset instead of the prefix.
  if (
    !replacesItemId &&
    (incoming.type === 'plan' || (incoming.type === 'text' && !incoming.parentToolUseId)) &&
    existing?.type === incoming.type &&
    isActiveStatus(incoming.status) &&
    (existing.content.startsWith(incoming.content) ||
      (existing.contentOriginalChars !== undefined &&
        existing.contentOriginalChars > codePointLength(incoming.content)))
  )
    return message
  const blocks = appended ?? mergeBlock(source, mergeToolSnapshot(existing, incoming), index)
  const item = { id: incoming.id, type: 'block' as const }
  const lastTextIndex = order.textIndices.at(-1)
  const insertBeforeReply =
    !slot && !replacesItemId && message.status === 'completed' && lastTextIndex !== undefined
  const ordered = appended
    ? appendDisplayBlock(items, incoming.id, insertBeforeReply ? lastTextIndex : undefined)
    : insertBeforeReply
      ? [...items.slice(0, lastTextIndex), item, ...items.slice(lastTextIndex)]
      : upsertDisplayItem(items, item, replacesItemId)
  return {
    ...clearError(message),
    ...withDisplayItems(ordered),
    blocks,
    ...(incoming.type === 'file_changes' &&
      rootProcessingBlocks(blocks)?.includes(incoming) && { fileChanges: incoming.fileChanges }),
    status:
      isActiveStatus(incoming.status) && message.status !== 'completed'
        ? 'streaming'
        : message.status,
    streamingThinkingContent: thinkingAfterBlock(message, blocks, incoming, true),
  }
}

function applyRootToolResult(
  message: ChatMessage,
  blockId: string,
  inline: ChatProcessingBlock | null,
  updates: BlockUpdates
) {
  const status = updates.status ?? inline?.status
  if (
    !message.blocks ||
    message.runtimeStatus === 'cancelled' ||
    (inline && inline.type !== 'tool') ||
    !status ||
    !isTerminalBlockStatus(status)
  )
    return
  const items = message.runtimeDisplayItems
  const slot = items && displayOrder(items).positions.get(blockId)
  // A snapshot can replace prose or introduce a previously unseen tool.
  if ((items || inline) && (!slot?.block || slot.repeated)) return
  const blocks = settleRootTool(message.blocks, blockId, updates, inline ?? undefined)
  if (!blocks) return
  return {
    ...clearError(message),
    blocks,
    ...(inline &&
      items && {
        ...withDisplayItems(items),
        streamingThinkingContent: thinkingAfterBlock(message, blocks, inline, true),
      }),
  }
}

function applyResponseBlockUpdate(
  state: ChatMessage[],
  identity: StreamIdentity,
  data: Record<string, unknown>
): ChatMessage[] {
  const inline = normalizeBlock(identity.subtaskId, data.block, 0)
  const blockId = idValue(data.blockId) ?? idValue(data.block_id) ?? inline?.id
  if (!blockId) return state
  const updates = blockUpdates(record(data.updates))
  if (inline?.parentToolUseId && inline.id !== blockId) return state
  return updateAssistant(
    state,
    {
      ...identity,
      itemId: blockId,
      parentToolUseId: inline?.parentToolUseId ?? updates.parentToolUseId,
    },
    message => {
      const target = nativeSubagentBlock(message, blockId)
      const settled = !target && applyRootToolResult(message, blockId, inline, updates)
      if (settled) return settled
      if (target?.block && target.block.type !== 'subagent') {
        if (
          (updates.parentToolUseId !== undefined && updates.parentToolUseId !== target.agent.id) ||
          (inline &&
            (inline.type !== target.block.type || inline.parentToolUseId !== target.agent.id)) ||
          !acceptsNativeBlockEvent(target, updates.status ?? inline?.status)
        )
          return message
        delete updates.parentToolUseId
      }
      if (target?.block && inline?.type === 'tool') {
        const { block } = target
        if (block.type !== 'tool' || block.toolName !== inline.toolName) return message
        // A command's final snapshot can omit all output already streamed.
        const snapshot = blockUpdates({ ...inline })
        delete snapshot.parentToolUseId
        if (snapshot.toolOutput == null || snapshot.toolOutput === '') delete snapshot.toolOutput
        return updateBlock(message, blockId, { ...snapshot, ...updates })
      }
      const withBlock = inline ? createBlock(message, inline) : message
      if (inline?.parentToolUseId && !target && withBlock === message) return message
      return updateBlock(withBlock, blockId, updates)
    }
  )
}

export function blockUpdates(updates: Record<string, unknown>): BlockUpdates {
  const toolInput = parseRecord(updates.toolInput ?? updates.tool_input)
  const contentDelta = updates.contentDelta ?? updates.content_delta
  const contentOffset = finiteNumber(updates.contentOffset ?? updates.content_offset)
  const toolOutputDelta = updates.toolOutputDelta ?? updates.tool_output_delta
  const completedAt = finiteNumber(updates.completedAt ?? updates.completed_at)
  const durationMs = finiteNumber(updates.durationMs ?? updates.duration_ms)
  const fileChanges = normalizeFileChanges(updates.fileChanges ?? updates.file_changes)
  const agentStatus = updates.agentStatus ?? updates.agent_status
  return {
    ...(typeof updates.output === 'string' && { output: updates.output }),
    ...(typeof updates.summary === 'string' && { summary: updates.summary }),
    ...(typeof (updates.parentToolUseId ?? updates.parent_tool_use_id) === 'string' && {
      parentToolUseId: String(updates.parentToolUseId ?? updates.parent_tool_use_id),
    }),
    ...((agentStatus === 'running' || agentStatus === 'done' || agentStatus === 'interrupted') && {
      agentStatus,
    }),
    ...(typeof updates.content === 'string' && { content: updates.content }),
    ...(typeof contentDelta === 'string' && { contentDelta }),
    ...(contentOffset !== undefined && { contentOffset }),
    ...(toolInput && { toolInput }),
    ...((updates.toolOutput ?? updates.tool_output) !== undefined && {
      toolOutput: updates.toolOutput ?? updates.tool_output,
    }),
    ...(typeof toolOutputDelta === 'string' && { toolOutputDelta }),
    ...((updates.renderPayload ?? updates.render_payload) !== undefined && {
      renderPayload: updates.renderPayload ?? updates.render_payload,
    }),
    ...(fileChanges && { fileChanges }),
    ...(typeof updates.status === 'string' && {
      status: normalizeBlockStatus(updates.status),
    }),
    ...(completedAt !== undefined && { completedAt }),
    ...(durationMs !== undefined && { durationMs }),
  }
}

function updateBlock(message: ChatMessage, blockId: string, updates: BlockUpdates): ChatMessage {
  if (!message.blocks) return message
  const position = blockPosition(message.blocks, blockId)
  if (!position) return message
  if (position.parent) return updateNestedChild(message, blockId, updates)
  const current = message.blocks[position.index]!
  if (updates.status && isTerminalBlockStatus(current.status) && isActiveStatus(updates.status))
    return message
  const blocks = replaceBlockContents(
    message.blocks,
    position.index,
    applyMobileBlockUpdate(current, updates)
  )
  const updatedMessage = {
    ...clearError(message),
    blocks,
    status:
      updates.status && isActiveStatus(updates.status) && message.status !== 'completed'
        ? 'streaming'
        : message.status,
    streamingThinkingContent: thinkingAfterBlock(message, blocks, current),
  }
  if (sameBlockLayout(message.blocks, blocks)) return updatedMessage
  const fileChanges = fileChangesFromBlocks(blocks)
  return fileChanges ? { ...updatedMessage, fileChanges } : updatedMessage
}

function applyToolDone(
  state: ChatMessage[],
  identity: StreamIdentity,
  data: Record<string, unknown>
): ChatMessage[] {
  const item = record(data.item)
  const blockId = callIdFromItem(item) ?? callIdFromData(data)
  if (!blockId) return state
  const toolInput = toolInputFrom(data, item)
  const output = item.output ?? data.output ?? data.failure_reason
  const failed =
    data.failure_reason !== undefined || ['error', 'failed'].includes(String(item.status))
  return updateAssistant(state, identity, message =>
    updateBlock(message, blockId, {
      status: failed ? 'error' : 'done',
      ...(Object.keys(toolInput).length && { toolInput }),
      ...(output !== undefined && { toolOutput: output }),
      ...(item.renderPayload !== undefined && { renderPayload: item.renderPayload }),
    })
  )
}

function toolBlockFromItem(
  subtaskId: string,
  data: Record<string, unknown>
): ChatProcessingBlock | null {
  const item = record(data.item)
  const type = stringValue(item.type)
  if (
    !type ||
    !['function_call', 'mcp_call', 'shell_call', 'image_generation_call'].includes(type)
  ) {
    return null
  }
  const id = callIdFromItem(item)
  if (!id) return null
  return {
    id,
    subtaskId,
    type: 'tool',
    toolName: toolName(item),
    toolInput: toolInputFrom(data, item),
    ...(item.renderPayload !== undefined && { renderPayload: item.renderPayload }),
    status: data.argument_status === 'streaming' ? 'generating_arguments' : 'pending',
    createdAt: Date.now(),
  }
}

function updateAssistantById(
  state: ChatMessage[],
  id: string,
  update: (message: ChatMessage) => ChatMessage
): ChatMessage[] {
  const index = state.findIndex(message => message.role === 'assistant' && message.id === id)
  if (index < 0) {
    return [
      ...state,
      update({
        id,
        role: 'assistant',
        content: '',
        status: 'pending',
        createdAt: Date.now(),
      }),
    ]
  }
  return state.map((message, messageIndex) => (messageIndex === index ? update(message) : message))
}

function streamIdentity(state: ChatMessage[], { payload, name }: RuntimeStreamEvent) {
  const data = eventData(payload)
  const base = transcriptEventIdentity(payload, data)
  if (!base?.subtaskId) return null
  const identity: StreamIdentity = {
    subtaskId: base.subtaskId,
    taskId: base.taskId,
    threadId: base.threadId,
    clientUserMessageId: base.clientUserMessageId,
    itemId:
      idValue(data.itemId) ??
      idValue(data.item_id) ??
      idValue(data.blockId) ??
      idValue(data.block_id) ??
      idValue(record(data.block).id) ??
      idValue(record(data.item).id) ??
      idValue(data.call_id),
  }
  return name === 'response.block.updated'
    ? nativeSubagentStatusTarget(state, identity, data)
    : identity
}

function eventData(payload: Record<string, unknown>): Record<string, unknown> {
  return record(payload.data)
}

function eventOffset(payload: Record<string, unknown>): number | undefined {
  return finiteNumber(payload.offset) ?? finiteNumber(eventData(payload).offset)
}

function reasoningContent(name: string, data: Record<string, unknown>): string {
  if (name === 'response.reasoning_summary_text.delta') return stringValue(data.delta) ?? ''
  const part = record(data.part)
  return part.type === 'reasoning' ? (stringValue(part.text) ?? '') : ''
}

function streamError(payload: Record<string, unknown>, data: Record<string, unknown>): string {
  const error = data.error
  if (typeof error === 'string') return error
  return (
    stringValue(payload.error) ??
    stringValue(data.message) ??
    stringValue(record(error).message) ??
    stringValue(data.delta) ??
    'Response stream error'
  )
}

function toolInputFrom(
  data: Record<string, unknown>,
  item: Record<string, unknown>
): Record<string, unknown> {
  const input =
    parseRecord(data.arguments_summary) ??
    parseRecord(item.input) ??
    parseRecord(item.arguments) ??
    parseRecord(data.arguments) ??
    {}
  const normalized = { ...input }
  if ('cmd' in normalized && !('command' in normalized)) {
    normalized.command = normalized.cmd
    delete normalized.cmd
  }
  if ('workdir' in normalized && !('cwd' in normalized)) {
    normalized.cwd = normalized.workdir
    delete normalized.workdir
  }
  return normalized
}

function toolName(item: Record<string, unknown>): string {
  const type = stringValue(item.type)
  const name =
    stringValue(item.name) ??
    stringValue(item.server_label) ??
    (type === 'shell_call' ? 'bash' : type === 'mcp_call' ? 'mcp' : 'unknown')
  return name === 'exec_command' || name === 'exec' ? 'bash' : name
}

function callIdFromItem(item: Record<string, unknown>): string | undefined {
  return idValue(item.call_id) ?? idValue(item.callId) ?? idValue(item.id)
}

function callIdFromData(data: Record<string, unknown>): string | undefined {
  return idValue(data.call_id) ?? idValue(data.callId) ?? idValue(data.item_id)
}

function mergeBlock(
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

function clearError(message: ChatMessage): ChatMessage {
  const { error: _error, errorType: _errorType, ...clear } = message
  return clear
}

function terminalStatus(status: string | null | undefined): ChatMessage['status'] {
  const normalized = status?.toLowerCase()
  if (normalized === 'failed' || normalized === 'error') return 'failed'
  if (
    ['pending', 'streaming', 'running', 'in_progress', 'inprogress', 'busy'].includes(
      normalized ?? ''
    )
  ) {
    return normalized === 'pending' ? 'pending' : 'streaming'
  }
  return 'completed'
}
