import { externalApprovalPresentation } from '@/features/todo/standInExternalApproval'
import type { ProcessingBlock, RuntimeConversationTurn, WorkbenchMessage } from '@/types/workbench'
import {
  projectRuntimeConversationTurns,
  retainProjectionForTailItem,
  runtimeTurnTailRevisionKey,
} from '@wegent/chat-core/runtime-conversation-turns'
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

const splitReplies = new WeakMap<ReadonlyMap<string, string>, Map<string, WorkbenchMessage[]>>()

function outcomeReplies(
  message: WorkbenchMessage,
  timestamps: ReadonlyMap<string, string>
): WorkbenchMessage[] {
  // A tail-only revision keeps its timestamp map and the preceding display items.
  const priorReplies = splitReplies.get(timestamps)
  const previous = priorReplies?.get(message.id)
  const previousReply = previous?.at(-1)
  const tail = message.runtimeDisplayItems?.at(-1)
  if (
    previous &&
    previousReply &&
    tail?.type === 'assistant_text' &&
    previousReply.runtimeDisplayItems?.[0]?.id === tail.id
  ) {
    const replies = previous.slice()
    replies[replies.length - 1] = {
      ...previousReply,
      content: tail.content,
      runtimeDisplayItems: [tail],
    }
    priorReplies?.set(message.id, replies)
    return replies
  }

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
  const replies = items.map((item, index) => ({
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
  // A synthesized or combined timestamp map cannot identify a native tail chain.
  if (timestamps !== emptyTimestamps) {
    const cache = priorReplies ?? new Map<string, WorkbenchMessage[]>()
    cache.set(message.id, replies)
    splitReplies.set(timestamps, cache)
  }
  return replies
}

interface OutcomeTurn {
  turn: RuntimeConversationTurn
  timestamps: ReadonlyMap<string, string>
}

const outcomeTurns = new WeakMap<RuntimeConversationTurn, OutcomeTurn>()
const latestOutcomeTails = new WeakMap<object, OutcomeTurn>()
const emptyTimestamps = new Map<string, string>()
const outcomeMessages = new WeakMap<
  WorkbenchMessage,
  { timestamps: ReadonlyMap<string, string>; replies: WorkbenchMessage[] }
>()

function visibleOutcomeTurn(turn: RuntimeConversationTurn): OutcomeTurn {
  const cached = outcomeTurns.get(turn)
  if (cached) return cached

  const revisionKey = runtimeTurnTailRevisionKey(turn)
  const previous = latestOutcomeTails.get(revisionKey)
  const tail = turn.items.at(-1)
  const previousTail = previous?.turn.items.at(-1)
  if (previous && tail?.type === 'block' && tail.block.type === 'thinking') {
    outcomeTurns.set(turn, previous)
    return previous
  }
  if (
    previous &&
    tail?.type === 'assistant_text' &&
    previousTail?.type === 'assistant_text' &&
    previousTail.id === tail.id &&
    Boolean(previousTail.content.trim()) === Boolean(tail.content.trim())
  ) {
    const items = previous.turn.items.slice()
    items[items.length - 1] = tail
    const outcome = { ...previous, turn: { ...previous.turn, items } }
    retainProjectionForTailItem(previous.turn, outcome.turn)
    outcomeTurns.set(turn, outcome)
    latestOutcomeTails.set(revisionKey, outcome)
    return outcome
  }

  let hasReplySinceUser = false
  const timestamps = new Map<string, string>()
  const items = turn.items.flatMap<RuntimeConversationTurn['items'][number]>(item => {
    if (item.type === 'user_message') {
      hasReplySinceUser = false
      const message = externalApprovalPresentation(item.message)
      return [message === item.message ? item : { ...item, message }]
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
  latestOutcomeTails.set(revisionKey, outcome)
  return outcome
}

export function projectConversationOutcomeTurn(
  turn: RuntimeConversationTurn
): RuntimeConversationTurn {
  return visibleOutcomeTurn(turn).turn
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
    if (message.role !== 'assistant')
      return [
        !turns.length && message.role === 'user' ? externalApprovalPresentation(message) : message,
      ]
    const timestamps = timestampsByTurn.get(message.turnId ?? null) ?? emptyTimestamps
    const cached = outcomeMessages.get(message)
    if (cached?.timestamps === timestamps) return cached.replies
    const replies = outcomeReplies(message, timestamps)
    outcomeMessages.set(message, { timestamps, replies })
    return replies
  })
  return { messages: visibleMessages, turns: visibleTurns }
}
