import type {
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import { isAutomatedRuntimeUserMessage } from '@wegent/chat-core/runtime-user-input'
import { stripPluginWorkspaceResultMarkers } from '@wegent/chat-core/plugin-workspace-result'
import {
  createHistoryFold,
  createHistoryProjection,
  createHistorySelection,
  createLastHistoryIndex,
  historyIdentity,
  historyParts,
  historyPrependOffset,
  isAcceptedPrompt,
  SnapshotMap,
} from '@wegent/chat-core/runtime-conversation-turns'
import {
  getDisplayProcessingBlocks,
  isCancelledAssistantMessage,
} from './assistantMessagePresentation'
import { isStandInActivityMessage, isCompletedStandInActivityTrace } from './standInActivity'
import { questionPresentationOverrides } from './answeredQuestionPresentation'
import { getMessageLayoutSignature } from './messagePretextLayout'

// Search, scroll restoration and guidance all target the first occurrence.
// Build the index only for a transcript that actually needs a lookup.
const messagePositions = createHistoryFold<WorkbenchMessage, SnapshotMap<number>>(
  (rows, previous, history) => {
    const positions = previous?.fork() ?? new SnapshotMap<number>()
    const offset = history.length - rows.length
    rows.forEach(({ id }, index) => {
      if (positions.get(id) === undefined) positions.set(id, offset + index)
    })
    return positions
  }
)

export function findMessageIndex(messages: WorkbenchMessage[], id: string) {
  const { index, history, tail } = messagePositions(messages)
  const position = index.get(id)
  if (position !== undefined) return position
  const live = tail.findIndex(message => message.id === id)
  return live < 0 ? -1 : history.length + live
}

function retainedScrollBoundary(
  previous: WorkbenchMessage[],
  messages: WorkbenchMessage[],
  shift: number
) {
  const last = previous.length - 1
  const tail = previous[last]
  const shifted = last + shift
  if (messages[shifted]?.id === tail.id) return shifted
  if (messages.at(-1)?.id === tail.id) return messages.length - 1

  // Guidance or completion can remove an empty assistant, even in a turn
  // without a prompt. The preceding row still separates history from sends.
  const predecessor =
    tail.role === 'assistant' && !tail.content && tail.turnId ? previous[last - 1] : undefined
  if (predecessor && messages[shifted - 1]?.id === predecessor.id) return shifted - 1

  // A rebuilt projection may have a different origin.
  const position = findMessageIndex(messages, tail.id)
  return position < 0 && predecessor ? findMessageIndex(messages, predecessor.id) : position
}

// A pending send can hide the last accepted prompt. Its position may change
// when history loads in the same commit as the pending send's rollback.
const lastAcceptedPromptIndex = createLastHistoryIndex<WorkbenchMessage>(
  message => isAcceptedPrompt(message) && !isAutomatedRuntimeUserMessage(message)
)

export function hasNewScrollPrompt(
  previous: { messages: WorkbenchMessage[]; user: string | null; guidance: string | null },
  messages: WorkbenchMessage[],
  userIndex: number,
  guidanceIndex: number
): boolean {
  const user = messages[userIndex]
  const guidance = messages[guidanceIndex]
  const userChanged = user !== undefined && user.id !== previous.user
  const guidanceChanged = guidance !== undefined && guidance.id !== previous.guidance
  if (!userChanged && !guidanceChanged) return false

  const shift = historyPrependOffset(messages) - historyPrependOffset(previous.messages)
  // A failed send exposes the preceding prompt. Check both positions because
  // rebuilding the transcript on rollback can reset the page offset.
  function retained(index: number, id: string) {
    return (
      previous.messages[index - shift]?.id === id ||
      (shift !== 0 && previous.messages[index]?.id === id)
    )
  }
  let newUser = userChanged && (previous.user === null || !retained(userIndex, user.id))
  if (newUser && isAcceptedPrompt(user)) {
    if (previous.user === null) return true
    const accepted = lastAcceptedPromptIndex(previous.messages)
    if (previous.messages[accepted]?.id !== user.id) return true
    newUser = false
  }
  const newGuidance = guidanceChanged && !retained(guidanceIndex, guidance.id)
  if (!newUser && !newGuidance) return false

  // Paging and rollback may land together. A retained tail still separates
  // restored history from new sends even if the page offset was reset.
  const tail = previous.messages.at(-1)
  if (!tail) return newUser && userIndex === messages.length - 1
  const position = retainedScrollBoundary(previous.messages, messages, shift)
  if (position < 0) {
    return (
      (newUser && previous.user !== null) ||
      (newGuidance && Date.parse(guidance.createdAt) > Date.parse(tail.createdAt))
    )
  }
  return (newUser && userIndex > position) || (newGuidance && guidanceIndex > position)
}

// A streaming item can be anywhere in the transcript, including before a later prompt.
const visitScrollUpdates = createHistorySelection<WorkbenchMessage>(
  message => message.status === 'streaming'
)
interface MessageScrollState {
  lastStreamingIndex: number
  streaming: WorkbenchMessage[]
}
const scrollStates = new WeakMap<WorkbenchMessage[], MessageScrollState>()

export function messageScrollState(messages: WorkbenchMessage[]): MessageScrollState {
  const cached = scrollStates.get(messages)
  if (cached) return cached
  const state: MessageScrollState = {
    lastStreamingIndex: -1,
    streaming: [],
  }
  visitScrollUpdates(messages, (message, index) => {
    state.lastStreamingIndex = index
    state.streaming.push(message)
  })
  scrollStates.set(messages, state)
  return state
}

export function streamingLayoutChanged(previous: WorkbenchMessage[], messages: WorkbenchMessage[]) {
  // A previously settled row always differs because status is part of its signature.
  const before = new Map<string, WorkbenchMessage>()
  for (const message of messageScrollState(previous).streaming) {
    if (!before.has(message.id)) before.set(message.id, message)
  }
  return messageScrollState(messages).streaming.some(message => {
    const prior = before.get(message.id)
    return (
      !prior ||
      message.content.length !== prior.content.length ||
      getMessageLayoutSignature(message) !== getMessageLayoutSignature(prior)
    )
  })
}

// Resolving linked answers can rebuild the array while preserving unrelated immutable blocks.
const blockVisibility = new WeakMap<NonNullable<WorkbenchMessage['blocks']>, boolean>()

function shouldRenderMessage(message: WorkbenchMessage, allowEmptyStreaming = true): boolean {
  if (message.role !== 'assistant') return true
  if ((allowEmptyStreaming && message.status === 'streaming') || message.status === 'failed')
    return true
  if (isCancelledAssistantMessage(message)) return true
  if (message.fileChanges || message.references?.length || message.memoryCitations?.length)
    return true
  if (stripPluginWorkspaceResultMarkers(message.content).trim()) return true
  if (!message.blocks?.length) return false
  const cached = blockVisibility.get(message.blocks)
  if (cached !== undefined) return cached
  const visible = getDisplayProcessingBlocks(message.blocks).length > 0
  blockVisibility.set(message.blocks, visible)
  return visible
}

const lastActivity = createLastHistoryIndex<WorkbenchMessage>(isStandInActivityMessage)
const projectVisibleMessages = createHistoryProjection<WorkbenchMessage>((message, original) =>
  shouldRenderMessage(message, message === original)
)
type Turns = Pick<ReadonlyMap<string, RuntimeConversationTurn>, 'get'> & {
  rows: RuntimeConversationTurn[]
}

interface TurnActivity {
  // An ordinary user owns the turn, even when a trigger arrives later.
  trigger?: WorkbenchMessage | false
  assistant?: boolean
}
type ActivityIndex = SnapshotMap<TurnActivity>

function indexActivity(rows: WorkbenchMessage[], previous?: ActivityIndex) {
  const index = previous?.fork() ?? new SnapshotMap<TurnActivity>()
  for (const message of rows) {
    const { turnId } = message
    if (!turnId) continue
    const turn = index.get(turnId)
    if (message.role === 'user' && turn?.trigger !== false) {
      index.set(turnId, { ...turn, trigger: isStandInActivityMessage(message) && message })
    } else if (message.role === 'assistant' && !turn?.assistant) {
      index.set(turnId, { ...turn, assistant: true })
    }
  }
  return index
}
const activityPages = createHistoryFold<WorkbenchMessage, ActivityIndex>(indexActivity)

function showActivity(turn: RuntimeConversationTurn | undefined) {
  return Boolean(
    turn &&
    (turn.status !== 'done' ||
      turn.error ||
      turn.stoppedNotice ||
      turn.fileChanges ||
      turn.references?.length ||
      turn.memoryCitations?.length)
  )
}

interface ActivityContext {
  turns: object
  changes: Map<string, boolean | null>
}
const contexts = new WeakMap<ActivityIndex, ActivityContext>()

// Only changes in the tail that affect an earlier assistant can alter the prefix.
function activityContext(
  stable: ActivityIndex,
  live: WorkbenchMessage[],
  activity: (id: string) => WorkbenchMessage | undefined,
  turns: Turns
) {
  const { history, tail } = historyParts(turns.rows)
  const identity = historyIdentity(history)
  const changes = new Map<string, boolean | null>()
  function consider(id: string) {
    const prior = stable.get(id)
    if (!prior?.assistant) return
    if (activity(id)) changes.set(id, showActivity(turns.get(id)))
    else if (prior.trigger) changes.set(id, null)
  }
  for (const row of live) if (row.role === 'user' && row.turnId) consider(row.turnId)
  for (const turn of tail) if (turn.id) consider(turn.id)
  if (!changes.size) return identity
  const previous = contexts.get(stable)
  if (
    previous?.turns === identity &&
    previous.changes.size === changes.size &&
    [...changes].every(([id, value]) => previous.changes.get(id) === value)
  )
    return previous
  const context = { turns: identity, changes }
  contexts.set(stable, context)
  return context
}

export function visibleMessageHistory(
  source: WorkbenchMessage[],
  resolved: WorkbenchMessage[],
  turns: Turns,
  hideAnswered: boolean
) {
  const overrides = questionPresentationOverrides(source, resolved, hideAnswered)
  if (lastActivity(resolved) < 0) {
    return {
      visibleMessages: projectVisibleMessages(resolved, overrides),
      activityTurns: undefined,
    }
  }
  const { index: stable, tail } = activityPages(resolved)
  const current = tail.length ? indexActivity(tail, stable) : stable
  function activity(id: string) {
    return current.get(id)?.trigger || undefined
  }
  function shouldInclude(message: WorkbenchMessage, original: WorkbenchMessage) {
    if (isStandInActivityMessage(original)) return false
    const questionSummaryRemoved = message !== original
    if (questionSummaryRemoved && !shouldRenderMessage(message, false)) return false
    if (message.turnId && message.role === 'assistant' && activity(message.turnId)) {
      if (message.status !== 'done' || showActivity(turns.get(message.turnId))) return true
      if (isCompletedStandInActivityTrace(message)) return false
    }
    return questionSummaryRemoved || shouldRenderMessage(message)
  }
  const visibleMessages = projectVisibleMessages(resolved, overrides, {
    filter: shouldInclude,
    context: activityContext(stable, tail, activity, turns),
    sealedContext: historyIdentity(turns.rows),
  })
  return { visibleMessages, activityTurns: { get: activity } }
}
