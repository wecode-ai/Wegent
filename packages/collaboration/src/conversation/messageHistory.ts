import type {
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import { stripPluginWorkspaceResultMarkers } from '@wegent/chat-core/plugin-workspace-result'
import {
  createHistoryFold,
  createHistoryProjection,
  createHistorySelection,
  createLastHistoryIndex,
  historyParts,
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
const noActivities = new Map<string, WorkbenchMessage>()
const projectVisibleMessages = createHistoryProjection<WorkbenchMessage>((message, original) =>
  shouldRenderMessage(message, message === original)
)
type Turns = Pick<ReadonlyMap<string, RuntimeConversationTurn>, 'get'> & {
  rows: RuntimeConversationTurn[]
}

interface ActivityIndex {
  triggers: Map<string, WorkbenchMessage>
  users: Set<string>
  assistants: Set<string>
}
const activityPages = new WeakMap<WorkbenchMessage[], ActivityIndex>()

// A later ordinary user message can turn automated activity into a human conversation.
function indexActivity(rows: WorkbenchMessage[]) {
  const cached = activityPages.get(rows)
  if (cached) return cached
  const triggers = new Map<string, WorkbenchMessage>()
  const users = new Set<string>()
  const assistants = new Set<string>()
  for (const message of rows) {
    const { turnId } = message
    if (!turnId) continue
    if (isStandInActivityMessage(message)) triggers.set(turnId, message)
    else if (message.role === 'user') users.add(turnId)
    else if (message.role === 'assistant') assistants.add(turnId)
  }
  const index = { triggers, users, assistants }
  activityPages.set(rows, index)
  return index
}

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
  turns: RuntimeConversationTurn[]
  changes: Map<string, boolean | null>
}
const contexts = new WeakMap<ActivityIndex, ActivityContext>()

// Only changes in the tail that affect an earlier assistant can alter the prefix.
function activityContext(
  stable: ActivityIndex,
  live: ActivityIndex,
  activity: (id: string) => WorkbenchMessage | undefined,
  turns: Turns
) {
  const { history, tail } = historyParts(turns.rows)
  const changes = new Map<string, boolean | null>()
  function consider(id: string) {
    if (!stable.assistants.has(id)) return
    if (activity(id)) changes.set(id, showActivity(turns.get(id)))
    else if (stable.triggers.has(id)) changes.set(id, null)
  }
  live.users.forEach(consider)
  live.triggers.forEach((_, id) => consider(id))
  for (const turn of tail) if (turn.id) consider(turn.id)
  const previous = contexts.get(stable)
  if (
    previous?.turns === history &&
    previous.changes.size === changes.size &&
    [...changes].every(([id, value]) => previous.changes.get(id) === value)
  )
    return previous
  const context = { turns: history, changes }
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
      activityTurns: noActivities,
    }
  }
  const { history, tail } = historyParts(resolved)
  const stable = indexActivity(history)
  const live = indexActivity(tail)
  function activity(id: string) {
    if (stable.users.has(id) || live.users.has(id)) return
    return live.triggers.get(id) ?? stable.triggers.get(id)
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
  const context = activityContext(stable, live, activity, turns)
  const visibleMessages = projectVisibleMessages(resolved, overrides, {
    filter: shouldInclude,
    context,
  })
  return { visibleMessages, activityTurns: { get: activity } }
}
