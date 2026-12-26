import { commandExecutionPayload } from '../../../packages/chat-core/src/command-execution'
import {
  eventBase,
  eventResult,
  idField,
  optionalFiniteNumberField,
  recordField,
  stringField,
} from '../../../packages/chat-core/src/response-api-decoder'
import {
  isActiveStatus,
  normalizeBlockStatus,
  isTerminalBlockStatus,
} from './mobileProcessingBlocks'
import { chatReducer, type ChatAction } from './chatReducer'
import { appendTextDelta, streamTextLength } from './mobileMessageFields'
import { nativeSubagentTarget } from './mobileMessageOrdering'
import type { ChatMessage, RuntimeTranscriptResponse } from '@/types/runtime'

export function hydrateRuntimeTranscript(
  previous: ChatMessage[],
  transcript: RuntimeTranscriptResponse,
  buffered: ChatAction[],
  loaded: boolean,
  options: { superseded?: ReadonlySet<string>; changedThread?: boolean; recovering?: boolean } = {}
): { messages: ChatMessage[]; resetPagination: boolean } {
  const superseded = options.superseded ?? new Set(transcript.supersededTurnIds)
  previous = excludeSupersededMessages(previous, superseded)
  const incoming = excludeSupersededMessages(transcript.messages, superseded)
  const snapshot = chatReducer([], { type: 'replace', messages: incoming })
  const snapshotIds = new Set(snapshot.map(message => message.id))
  // Disjoint pages cannot validate cached history or its pagination cursor.
  const firstOverlap = previous.findIndex(message => snapshotIds.has(message.id))
  const resetPagination = loaded && firstOverlap < 0
  const disjointRecovery = options.recovering && firstOverlap < 0
  const snapshotTurns = new Set<string>()
  const unanswered = new Set<string>()
  for (const message of snapshot) {
    const turn = message.subtaskId
    if (!turn) continue
    if (message.role === 'user' && !snapshotTurns.has(turn)) unanswered.add(turn)
    if (message.role === 'assistant') unanswered.delete(turn)
    snapshotTurns.add(turn)
  }
  const idle = transcript.running === false
  const completeHistory = idle && !transcript.beforeCursor && !transcript.hasMoreBefore
  // The latest page owns whole displayed turns. Discard obsolete local views
  // inside that range while preserving prior pages and sends not yet delivered.
  const retained = previous.filter(
    (message, index) =>
      (message.role === 'user' && message.pendingDelivery !== undefined && !message.subtaskId) ||
      snapshotIds.has(message.id) ||
      // A running page can publish the question before its already observed reply.
      (transcript.running === true &&
        message.role === 'assistant' &&
        message.status !== 'failed' &&
        message.subtaskId &&
        (unanswered.has(message.subtaskId) ||
          (!disjointRecovery &&
            message.status === 'streaming' &&
            !snapshotTurns.has(message.subtaskId)))) ||
      (!completeHistory &&
        (!message.subtaskId || !snapshotTurns.has(message.subtaskId)) &&
        !disjointRecovery &&
        !resetPagination &&
        (!idle || index < firstOverlap))
  )
  // Local sends can already have receipts before the first successful page.
  // A disjoint initial or recovery page precedes these live rows.
  let messages =
    firstOverlap < 0 && (!loaded || options.recovering)
      ? chatReducer(retained, { type: 'prepend', messages: incoming })
      : chatReducer(retained, {
          type: 'merge-latest',
          messages: incoming,
          running: transcript.running,
          recovering: options.recovering,
        })
  const statusByTurn = new Map<string, ChatMessage['status']>()
  const runningCommands = new Map<string, Set<string>>()
  for (const message of snapshot) {
    if (message.role !== 'assistant' || !message.subtaskId) continue
    statusByTurn.set(message.subtaskId, message.status)
    for (const block of message.blocks ?? []) {
      if (
        block.type !== 'tool' ||
        block.parentToolUseId ||
        commandExecutionPayload(block)?.status !== 'inProgress'
      )
        continue
      const commands = runningCommands.get(message.subtaskId) ?? new Set<string>()
      commands.add(block.id)
      runningCommands.set(message.subtaskId, commands)
    }
  }
  const observedText = indexAssistantText(previous)
  const snapshotText = indexAssistantText(snapshot)
  if (options.recovering) {
    // Legacy events have no position. Only an unchanged item proves that
    // the pre-disconnect cursor still identifies its next character.
    for (const [key, item] of snapshotText) {
      if (observedText.get(key)?.content !== item.content) observedText.delete(key)
    }
  }
  for (const action of buffered) {
    if (action.type === 'stream') {
      const { name, payload } = action.event
      const data = eventResult(payload)
      const { subtaskId, threadId } = transcriptEventIdentity(action)
      if (
        (subtaskId && superseded.has(subtaskId)) ||
        (threadId && transcript.threadId && threadId !== transcript.threadId) ||
        (options.changedThread && !threadId && (!subtaskId || !snapshotTurns.has(subtaskId)))
      )
        continue
      const turnStatus = subtaskId ? statusByTurn.get(subtaskId) : undefined
      const settled = turnStatus === 'completed' || turnStatus === 'failed'
      // A read started before a retry can still include the withdrawn draft,
      // even when the turn has since stopped. Removal never reopens a turn.
      if (
        subtaskId &&
        settled &&
        name !== 'response.output_text.discarded' &&
        !updatesIndependentBlock(
          name,
          data,
          runningCommands.get(subtaskId),
          subtaskId,
          turnStatus === 'completed' && (!options.changedThread || threadId) ? messages : undefined
        )
      )
        continue
      if (subtaskId && isTextDelta(name)) {
        const replay = positionBufferedTextDelta(action, subtaskId, observedText, snapshotText)
        if (replay) messages = chatReducer(messages, replay)
        continue
      }
    }
    messages = chatReducer(messages, action)
  }
  return { messages, resetPagination }
}

export function transcriptEventIdentity(action: Extract<ChatAction, { type: 'stream' }>) {
  const { payload } = action.event
  const data = eventResult(payload)
  return {
    subtaskId: eventBase(payload, data).subtaskId,
    threadId:
      idField(payload, 'threadId') ??
      idField(payload, 'thread_id') ??
      idField(data, 'threadId') ??
      idField(data, 'thread_id'),
  }
}

export function excludeSupersededMessages<
  T extends { subtaskId?: string | number | null; turnId?: string | number | null },
>(messages: T[], superseded: ReadonlySet<string>): T[] {
  if (superseded.size === 0) return messages
  return messages.filter(
    message => !superseded.has(String(message.turnId ?? message.subtaskId ?? ''))
  )
}

function isTextDelta(name: string): boolean {
  return name === 'response.output_text.delta' || name === 'response.refusal.delta'
}

function positionBufferedTextDelta(
  action: Extract<ChatAction, { type: 'stream' }>,
  subtaskId: string,
  observedText: Map<string, { content: string }>,
  snapshotText: ReadonlyMap<string, { content: string }>
): ChatAction | undefined {
  const { name, payload } = action.event
  const data = eventResult(payload)
  const itemId = idField(data, 'itemId') ?? idField(data, 'item_id')
  const key = textKey(subtaskId, itemId ?? `text-${subtaskId}`)
  const observed = observedText.get(key)
  const position = optionalFiniteNumberField(data, 'item_offset_chars')
  const itemOffset =
    itemId && position !== undefined && Number.isSafeInteger(position) && position >= 0
      ? position
      : undefined
  const offset =
    itemOffset ??
    optionalFiniteNumberField(data, 'block_offset') ??
    optionalFiniteNumberField(payload, 'offset') ??
    optionalFiniteNumberField(data, 'offset')
  const delta = stringField(data, 'delta') ?? ''
  if (observed !== undefined || offset === 0)
    observedText.set(key, appendTextDelta(observed ?? { content: '' }, delta, offset))
  if (itemOffset === undefined && (offset !== undefined || !snapshotText.has(key))) return action
  const blockOffset = itemOffset ?? (observed && streamTextLength(observed))
  if (blockOffset === undefined) return undefined
  return {
    type: 'stream',
    event: {
      name,
      payload: { ...payload, data: { ...data, block_offset: blockOffset } },
    },
  }
}

function textKey(turnId: string, itemId: string): string {
  return JSON.stringify([turnId, itemId])
}

function indexAssistantText(messages: ChatMessage[]) {
  const index = new Map<string, { content: string }>()
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.subtaskId) continue
    for (const block of message.blocks ?? []) {
      if (block.type === 'text') index.set(textKey(message.subtaskId, block.id), block)
    }
    for (const item of message.runtimeDisplayItems ?? []) {
      if (item.type === 'assistant_text') index.set(textKey(message.subtaskId, item.id), item)
    }
  }
  return index
}

function updatesIndependentBlock(
  eventName: string,
  data: Record<string, unknown>,
  running: ReadonlySet<string> | undefined,
  subtaskId: string,
  messages?: ChatMessage[]
): boolean {
  const created = eventName === 'response.block.created'
  if (!created && eventName !== 'response.block.updated') return false
  const inline = recordField(data, 'block')
  const id = idField(data, 'blockId') ?? idField(data, 'block_id') ?? idField(inline, 'id')
  if (!id) return false
  const updates = recordField(data, 'updates')
  const status = normalizeBlockStatus(
    stringField(updates, 'status') ?? stringField(inline, 'status')
  )
  const terminal = isTerminalBlockStatus(status)
  const parentId = inline.parentToolUseId ?? inline.parent_tool_use_id
  if (
    data.replacesItemId != null ||
    data.replaces_item_id != null ||
    updates.parentToolUseId != null ||
    updates.parent_tool_use_id != null
  )
    return false
  if (!created && terminal && running?.has(id) && parentId == null) return true
  const parent = typeof parentId === 'string' ? parentId : undefined
  if (!messages || (data.block != null && (idField(inline, 'id') !== id || !parent))) return false
  const target = nativeSubagentTarget(messages, subtaskId, id, parent)
  if (!target) return false
  const { agent, block } = target
  const active = isActiveStatus(agent.status)
  if (created && (block || !active)) return false
  if (inline.type === 'tool') {
    const name = inline.toolName ?? inline.tool_name
    const toolId = inline.toolUseId ?? inline.tool_use_id
    if (!name || typeof name !== 'string' || (toolId != null && toolId !== id)) return false
    // A tool can finish with just a snapshot. A known pending tool may also
    // receive its final output after the agent itself has completed.
    if (!created && !terminal) return false
    return block
      ? block.type === 'tool' && block.toolName === name && isActiveStatus(block.status)
      : active
  }
  if (created)
    return (
      (inline.type === 'text' || inline.type === 'thinking') && typeof inline.content === 'string'
    )
  if (!block || data.block != null || isTerminalBlockStatus(block.status)) return false
  if (terminal) return true
  if (!active || status !== 'streaming') return false
  if (block.type === 'tool')
    return typeof (updates.toolOutputDelta ?? updates.tool_output_delta) === 'string'
  return (
    (block.type === 'text' || block.type === 'thinking') &&
    typeof (updates.contentDelta ?? updates.content_delta) === 'string'
  )
}
