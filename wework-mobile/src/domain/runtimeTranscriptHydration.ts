import { commandExecutionPayload } from '../../../packages/chat-core/src/command-execution'
import {
  eventBase,
  eventResult,
  idField,
  recordField,
  stringField,
} from '../../../packages/chat-core/src/response-api-decoder'
import { normalizeBlockStatus, isTerminalBlockStatus } from './mobileProcessingBlocks'
import { chatReducer, type ChatAction } from './chatReducer'
import type { ChatMessage, RuntimeTranscriptResponse } from '@/types/runtime'

export function hydrateRuntimeTranscript(
  previous: ChatMessage[],
  transcript: RuntimeTranscriptResponse,
  buffered: ChatAction[],
  loaded: boolean
): { messages: ChatMessage[]; resetPagination: boolean } {
  const superseded = new Set(transcript.supersededTurnIds)
  previous = previous.filter(message => !message.subtaskId || !superseded.has(message.subtaskId))
  const snapshot = chatReducer([], { type: 'replace', messages: transcript.messages })
  const snapshotIds = new Set(snapshot.map(message => message.id))
  // Disjoint pages cannot validate cached history or its pagination cursor.
  const firstOverlap = previous.findIndex(message => snapshotIds.has(message.id))
  const resetPagination = loaded && firstOverlap < 0
  const snapshotTurns = new Set(
    snapshot.flatMap(message => (message.subtaskId ? [message.subtaskId] : []))
  )
  const idle = transcript.running === false
  const completeHistory = idle && !transcript.beforeCursor && !transcript.hasMoreBefore
  // The latest page owns whole displayed turns. Discard obsolete local views
  // inside that range while preserving prior pages and sends not yet delivered.
  const retained = previous.filter(
    (message, index) =>
      (message.role === 'user' && message.pendingDelivery !== undefined && !message.subtaskId) ||
      snapshotIds.has(message.id) ||
      (!completeHistory &&
        (!message.subtaskId || !snapshotTurns.has(message.subtaskId)) &&
        !resetPagination &&
        (!idle || index < firstOverlap))
  )
  let messages = chatReducer(retained, {
    type: 'merge-latest',
    messages: transcript.messages,
  })
  const statusByTurn = new Map<string, ChatMessage['status']>()
  const runningCommands = new Map<string, Set<string>>()
  for (const message of snapshot) {
    if (message.role !== 'assistant' || !message.subtaskId) continue
    statusByTurn.set(message.subtaskId, message.status)
    for (const block of message.blocks ?? []) {
      if (block.type !== 'tool' || commandExecutionPayload(block)?.status !== 'inProgress') continue
      const commands = runningCommands.get(message.subtaskId) ?? new Set<string>()
      commands.add(block.id)
      runningCommands.set(message.subtaskId, commands)
    }
  }
  for (const action of buffered) {
    if (action.type === 'stream') {
      const data = eventResult(action.event.payload)
      const { subtaskId } = eventBase(action.event.payload, data)
      if (subtaskId && superseded.has(subtaskId)) continue
      const turnStatus = subtaskId ? statusByTurn.get(subtaskId) : undefined
      const settled = turnStatus === 'completed' || turnStatus === 'failed'
      if (
        subtaskId &&
        settled &&
        !completesRunningCommand(action.event.name, data, runningCommands.get(subtaskId))
      )
        continue
    }
    messages = chatReducer(messages, action)
  }
  return { messages, resetPagination }
}

function completesRunningCommand(
  eventName: string,
  data: Record<string, unknown>,
  running: ReadonlySet<string> | undefined
): boolean {
  if (eventName !== 'response.block.updated' || !running?.size) return false
  const inline = recordField(data, 'block')
  const id = idField(data, 'blockId') ?? idField(data, 'block_id') ?? idField(inline, 'id')
  const status =
    stringField(recordField(data, 'updates'), 'status') ?? stringField(inline, 'status')
  return Boolean(id && running.has(id) && isTerminalBlockStatus(normalizeBlockStatus(status)))
}
