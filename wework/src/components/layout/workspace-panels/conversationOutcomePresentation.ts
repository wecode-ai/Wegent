import type { ProcessingBlock, RuntimeConversationTurn, WorkbenchMessage } from '@/types/workbench'
import { projectRuntimeConversationTurns } from '@wegent/chat-core/runtime-conversation-turns'
import { isRequestUserInputBlock } from '@wegent/chat-core/runtime-user-input'

function keepOutcomeBlock(block: ProcessingBlock): boolean {
  if (isRequestUserInputBlock(block)) return true
  if (block.type !== 'tool' || block.status !== 'done') return false
  const payload = block.renderPayload
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    'kind' in payload &&
    payload.kind === 'image_generation'
  )
}

function outcomeReplies(
  message: WorkbenchMessage,
  timestamps: ReadonlyMap<string, string>
): WorkbenchMessage[] {
  const blocks = message.blocks?.filter(keepOutcomeBlock) ?? []
  const blocksById = new Map(blocks.map(block => [block.id, block]))
  const items = message.runtimeDisplayItems?.filter(item =>
    item.type === 'block' ? blocksById.has(item.id) : Boolean(item.content.trim())
  )
  const clean = {
    ...message,
    blocks,
    runtimeDisplayItems: items,
    streamingThinkingContent: undefined,
  }
  const text = message.runtimeDisplayItems?.flatMap(item =>
    item.type === 'assistant_text' ? [item.content] : []
  )
  if (!items?.length || !text?.length || text.join('\n\n') !== message.content) return [clean]
  return items.map((item, index) => ({
    ...clean,
    id: `runtime-outcome:${message.turnId ?? message.id}:${item.id}`,
    content: item.type === 'assistant_text' ? item.content : '',
    blocks: item.type === 'block' ? [blocksById.get(item.id)!] : [],
    runtimeDisplayItems: [item],
    createdAt: timestamps.get(item.id) ?? message.createdAt,
    ...(index < items.length - 1
      ? {
          status: 'done' as const,
          runtimeStatus: 'done' as const,
          error: undefined,
          errorType: undefined,
          stoppedNotice: undefined,
          fileChanges: undefined,
          references: undefined,
          memoryCitations: undefined,
        }
      : {}),
  }))
}

interface OutcomeTurn {
  turn: RuntimeConversationTurn
  timestamps: ReadonlyMap<string, string>
}

const outcomeTurns = new WeakMap<RuntimeConversationTurn, OutcomeTurn>()
const emptyTimestamps = new Map<string, string>()
const outcomeMessages = new WeakMap<
  WorkbenchMessage,
  { timestamps: ReadonlyMap<string, string>; replies: WorkbenchMessage[] }
>()

function visibleOutcomeTurn(turn: RuntimeConversationTurn): OutcomeTurn {
  const cached = outcomeTurns.get(turn)
  if (cached) return cached

  let hasReplySinceUser = false
  const timestamps = new Map<string, string>()
  const items = turn.items.flatMap<RuntimeConversationTurn['items'][number]>(item => {
    if (item.type === 'user_message') {
      hasReplySinceUser = false
      return [item]
    }
    if (item.type === 'assistant_text') {
      if (item.content.trim()) hasReplySinceUser = true
      timestamps.set(item.id, item.createdAt)
      return [item]
    }
    if (keepOutcomeBlock(item.block)) return [item]
    // Each user boundary owns its acknowledgement, even after dispatching tools.
    if (item.block.type !== 'text' || !item.block.content.trim() || hasReplySinceUser) return []
    hasReplySinceUser = true
    const createdAt = new Date(item.block.createdAt).toISOString()
    timestamps.set(item.id, createdAt)
    return [
      {
        id: item.id,
        type: 'assistant_text' as const,
        content: item.block.content,
        createdAt,
      },
    ]
  })
  const outcome = { turn: { ...turn, items, streamingThinkingContent: undefined }, timestamps }
  outcomeTurns.set(turn, outcome)
  return outcome
}

/** Change only the view: native history, approvals and input coordination stay intact. */
export function conversationOutcomePresentation(
  messages: WorkbenchMessage[],
  turns: RuntimeConversationTurn[]
) {
  const visibleTurns: RuntimeConversationTurn[] = []
  const timestampsByTurn = new Map<string | null, ReadonlyMap<string, string>>()
  for (const turn of turns) {
    const outcome = visibleOutcomeTurn(turn)
    visibleTurns.push(outcome.turn)
    const previous = timestampsByTurn.get(outcome.turn.id)
    timestampsByTurn.set(
      outcome.turn.id,
      previous ? new Map([...previous, ...outcome.timestamps]) : outcome.timestamps
    )
  }
  const projectedMessages = turns.length ? projectRuntimeConversationTurns(visibleTurns) : messages
  // Native projection synthesizes guidance blocks, so apply the outcome view afterward.
  const visibleMessages = projectedMessages.flatMap(message => {
    if (message.role !== 'assistant') return [message]
    const timestamps = timestampsByTurn.get(message.turnId ?? null) ?? emptyTimestamps
    const cached = outcomeMessages.get(message)
    if (cached?.timestamps === timestamps) return cached.replies
    const replies = outcomeReplies(message, timestamps)
    outcomeMessages.set(message, { timestamps, replies })
    return replies
  })
  return { messages: visibleMessages, turns: visibleTurns }
}
