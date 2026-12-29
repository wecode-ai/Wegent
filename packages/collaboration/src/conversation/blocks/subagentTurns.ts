import type { RuntimeTurnNavigationItem } from '@wegent/chat-core/runtime'
import { nestWorkbenchProcessingBlocks, projectWorkbenchSubagentActivity } from '@wegent/chat-core'
import type { SubagentBlock, WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import {
  getProcessingAnchor,
  getSubagentConversationId,
  getSubagentState,
} from './subagentPresentation'
import { isHostActivityMessage } from '../standInActivity'

function stateCounts() {
  return { working: 0, failed: 0, interrupted: 0, done: 0 }
}

export interface SubagentTurn {
  counts: ReturnType<typeof stateCounts>
  id: string
  number: number
  graphRevision: object
  blocks: SubagentBlock[]
  parents?: Map<number, number>
}

type TurnDraft = { turn: SubagentTurn; matchingBlocks: number; matchingEdges: number }
type TurnEntry = { draft: TurnDraft; index: number }

type ConversationBlocks = NonNullable<WorkbenchMessage['blocks']>

const subagentConversationBlocks = new WeakMap<ConversationBlocks, ConversationBlocks>()
const noSubagentConversationBlocks: ConversationBlocks = []

function readSubagentConversationBlocks(blocks: WorkbenchMessage['blocks']): ConversationBlocks {
  if (!blocks?.length) return noSubagentConversationBlocks
  const cached = subagentConversationBlocks.get(blocks)
  if (cached) return cached

  const projected = projectWorkbenchSubagentActivity(blocks)
  // Only subagent nodes are consumed by the sidebar. Ordinary tool blocks
  // do not need to be deduplicated or assembled into a tree.
  const result = projected.some(block => block.type === 'subagent')
    ? nestWorkbenchProcessingBlocks(projected)
    : noSubagentConversationBlocks
  subagentConversationBlocks.set(blocks, result)
  return result
}

type Assignment = Pick<SubagentBlock, 'assignmentGroup' | 'assignmentIndex'>
export type ResumedAssignments = ReadonlyMap<string, Assignment>
const correctedBlocks = new WeakMap<SubagentBlock, SubagentBlock>()

function sameAssignment(left: Assignment, right: Assignment) {
  return (
    left.assignmentGroup === right.assignmentGroup && left.assignmentIndex === right.assignmentIndex
  )
}

// Transcript projection can clone an entire sibling group for a text delta.
// Compare only the fields consumed by the graph. Details always use fresh blocks.
function sameGraphMember(left: SubagentBlock, right: SubagentBlock) {
  return (
    left === right ||
    (getProcessingAnchor(left) === getProcessingAnchor(right) &&
      getSubagentConversationId(left) === getSubagentConversationId(right) &&
      left.title === right.title &&
      left.agentType === right.agentType &&
      left.agentId === right.agentId &&
      left.createdAt === right.createdAt &&
      getSubagentState(left) === getSubagentState(right) &&
      sameAssignment(left, right))
  )
}

function resumeBlock(incoming: SubagentBlock, original: Assignment) {
  const cached = correctedBlocks.get(incoming)
  if (cached && sameAssignment(cached, original)) return cached
  const block = {
    ...incoming,
    assignmentGroup: original.assignmentGroup,
    assignmentIndex: original.assignmentIndex,
  }
  correctedBlocks.set(incoming, block)
  return block
}

type SiblingGroups = Map<string, { group: string; next: number; seen: symbol }>

function assignmentSnapshot(groups: SiblingGroups = new Map()) {
  return {
    groups,
    byActivity: new Map<string, SubagentBlock>(),
    conversations: new Map<string, SubagentBlock>(),
  }
}

type AssignmentSnapshot = ReturnType<typeof assignmentSnapshot>

// Keep the avatar context stable across unrelated streaming updates in this pane.
export function createSubagentCollector() {
  let last: ResumedAssignments | undefined
  let previousTurns: Map<string, SubagentTurn> | undefined
  let scope: string | undefined
  let history: AssignmentSnapshot | undefined
  let navigation: RuntimeTurnNavigationItem[] | undefined
  const turnNumbers = new Map<string, number>()
  const userNumbers = new Map<string, number>()
  return (
    messages: WorkbenchMessage[],
    includeTurns: boolean,
    items?: RuntimeTurnNavigationItem[],
    paneKey?: string
  ) => {
    if (scope !== paneKey) {
      scope = paneKey
      history = undefined
      last = undefined
      previousTurns = undefined
    }
    if (includeTurns && items !== navigation) {
      navigation = items
      turnNumbers.clear()
      userNumbers.clear()
      for (const item of items ?? []) {
        if (item.turnId && !turnNumbers.has(item.turnId))
          turnNumbers.set(item.turnId, item.turnIndex + 1)
        userNumbers.set(item.userMessageId ?? item.id, item.turnIndex + 1)
      }
    }
    const current = assignmentSnapshot(history?.groups)
    const result = collectSubagentConversations(
      messages,
      includeTurns,
      current,
      history,
      turnNumbers,
      userNumbers,
      last,
      previousTurns
    )
    history = current
    last = result.resumed
    previousTurns = result.turnsById
    return result
  }
}

function collectSubagentConversations(
  messages: WorkbenchMessage[],
  includeTurns: boolean,
  current: AssignmentSnapshot,
  history: AssignmentSnapshot | undefined,
  turnNumbers: ReadonlyMap<string, number>,
  userNumbers: ReadonlyMap<string, number>,
  last?: ResumedAssignments,
  previousTurns?: ReadonlyMap<string, SubagentTurn>
) {
  let resumed: Map<string, Assignment> | undefined
  let unchanged = true
  const { byActivity, conversations, groups } = current
  const drafts = new Map<string, TurnDraft>()
  const assignments = new Map<string, TurnEntry>()
  const counts = stateCounts()
  const revision = Symbol()
  let activeGroups = 0
  let userNumber = 0
  let lastNumber = 0
  let userTurn: string | undefined

  // Reuse the transcript indexes. A dispatch anchor exists before the runtime
  // allocates a thread, and a thread can later resume under another anchor.
  function allocate(key: string, anchor: string, thread: string): Assignment {
    let slots = groups.get(key)
    if (!slots) {
      slots = { group: anchor, next: 0, seen: revision }
      groups.set(key, slots)
      activeGroups++
    } else if (slots.seen !== revision) {
      slots.seen = revision
      activeGroups++
    }
    const prior = history?.conversations.get(thread) ?? history?.byActivity.get(anchor)
    if (prior?.assignmentGroup === slots.group) {
      if (prior.assignmentIndex !== undefined && prior.assignmentIndex >= slots.next)
        slots.next = prior.assignmentIndex + 1
      return prior
    }
    return { assignmentGroup: slots.group, assignmentIndex: slots.next++ }
  }

  function assign(
    block: SubagentBlock,
    thread: string,
    id: string,
    previous?: SubagentBlock,
    parent?: TurnEntry
  ) {
    let assignment = assignments.get(thread)
    if (!assignment) {
      let draft = drafts.get(id)
      if (!draft) {
        lastNumber = turnNumbers.get(id) ?? Math.max(userNumber, lastNumber + 1)
        draft = {
          turn: { id, number: lastNumber, graphRevision: {}, blocks: [], counts: stateCounts() },
          matchingBlocks: 0,
          matchingEdges: 0,
        }
        drafts.set(id, draft)
      }
      const index = draft.turn.blocks.length
      assignment = { draft, index }
      assignments.set(thread, assignment)
      if (parent) {
        draft.turn.parents ??= new Map()
        draft.turn.parents.set(index, parent.index)
        if (previousTurns?.get(id)?.parents?.get(index) === parent.index) draft.matchingEdges++
      }
    }
    const { draft, index } = assignment
    const { turn } = draft
    // Count matches in the existing pass, including replacements on resume.
    const cached = previousTurns?.get(turn.id)?.blocks[index]
    if (previous) {
      turn.counts[getSubagentState(previous)]--
      if (cached && sameGraphMember(previous, cached)) draft.matchingBlocks--
    }
    if (cached && sameGraphMember(block, cached)) draft.matchingBlocks++
    turn.blocks[index] = block
    turn.counts[getSubagentState(block)]++
    return assignment
  }

  function collect(
    blocks: SubagentBlock['children'],
    id: string,
    parent?: TurnEntry,
    group = 'turn:' + id
  ) {
    for (const incoming of blocks ?? []) {
      if (incoming.type !== 'subagent') continue
      const thread = getSubagentConversationId(incoming)
      const previous = conversations.get(thread)
      // Resuming a thread may give it a new message-local group and position.
      // Keep its original look without mutating the cached projection.
      const anchor = getProcessingAnchor(incoming)
      const original = previous ?? allocate(group, anchor, thread)
      let block = incoming
      if (!sameAssignment(original, incoming)) {
        block = resumeBlock(incoming, original)
        resumed ??= new Map()
        const existing = last?.get(anchor)
        if (existing && sameAssignment(existing, block)) resumed.set(anchor, existing)
        else {
          unchanged = false
          resumed.set(anchor, {
            assignmentGroup: block.assignmentGroup,
            assignmentIndex: block.assignmentIndex,
          })
        }
      }
      byActivity.set(anchor, block)
      if (previous) counts[getSubagentState(previous)]--
      counts[getSubagentState(block)]++
      conversations.set(thread, block)
      // A thread keeps the turn of its first assignment, including later updates to its children.
      const owner = includeTurns ? assign(block, thread, id, previous, parent) : undefined
      if (block.children?.length) {
        // A parent keeps its assigned slot even as its thread ID and anchor change.
        const children = 'parent:' + block.assignmentIndex + ':' + block.assignmentGroup
        collect(block.children, owner?.draft.turn.id ?? id, owner, children)
      }
    }
  }

  for (const message of messages) {
    if (message.role === 'user' && !message.runtimeGuidance && !isHostActivityMessage(message)) {
      if (includeTurns) userNumber = userNumbers.get(message.id) ?? userNumber + 1
      userTurn = message.turnId ?? message.subtaskId ?? message.id
    }
    const blocks = readSubagentConversationBlocks(message.blocks)
    if (blocks.length)
      collect(blocks, message.turnId ?? message.subtaskId ?? userTurn ?? message.id)
  }

  // Streaming deltas reuse the same groups. Prune only when a group left the transcript.
  if (activeGroups < groups.size) {
    for (const [key, slots] of groups) {
      if (slots.seen !== revision) groups.delete(key)
    }
  }

  function focusTarget(activityId: string) {
    const block = byActivity.get(activityId)
    if (!block) return
    const thread = getSubagentConversationId(block)
    const assignment = assignments.get(thread)
    if (!assignment) return
    const {
      draft: { turn },
      index,
    } = assignment
    return {
      turnId: turn.id,
      activityId: getProcessingAnchor(turn.blocks[index]),
    }
  }

  const turnsById = new Map<string, SubagentTurn>()
  for (const { turn, matchingEdges, matchingBlocks } of drafts.values()) {
    const cached = previousTurns?.get(turn.id)
    const sameEdges =
      matchingEdges === (turn.parents?.size ?? 0) && matchingEdges === (cached?.parents?.size ?? 0)
    if (sameEdges && turn.parents) turn.parents = cached?.parents
    const reuse =
      sameEdges &&
      cached?.number === turn.number &&
      matchingBlocks === turn.blocks.length &&
      matchingBlocks === cached.blocks.length
    if (reuse) turn.graphRevision = cached.graphRevision
    turnsById.set(turn.id, turn)
  }
  return {
    byActivity,
    resumed: unchanged && last?.size === resumed?.size ? last : resumed,
    counts,
    total: conversations.size,
    turnsById,
    turns: Array.from(turnsById.values()).reverse(),
    focusTarget,
  }
}
