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

// Keep the avatar context stable across unrelated streaming updates in this pane.
export function createSubagentCollector() {
  let last: ResumedAssignments | undefined
  let previousTurns: Map<string, SubagentTurn> | undefined
  return (messages: WorkbenchMessage[], includeTurns: boolean) => {
    const result = collectSubagentConversations(messages, includeTurns, last, previousTurns)
    last = result.resumed
    previousTurns = result.turnsById
    return result
  }
}

export function collectSubagentConversations(
  messages: WorkbenchMessage[],
  includeTurns = true,
  last?: ResumedAssignments,
  previousTurns?: ReadonlyMap<string, SubagentTurn>
) {
  let resumed: Map<string, Assignment> | undefined
  let unchanged = true
  const byActivity = new Map<string, SubagentBlock>()
  const conversations = new Map<string, SubagentBlock>()
  const drafts = new Map<string, TurnDraft>()
  const assignments = new Map<string, TurnEntry>()
  const counts = stateCounts()
  let userNumber = 0
  let lastNumber = 0
  let userTurn: string | undefined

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
        lastNumber = Math.max(userNumber, lastNumber + 1)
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

  function collect(blocks: SubagentBlock['children'], id: string, parent?: TurnEntry) {
    for (const incoming of blocks ?? []) {
      if (incoming.type !== 'subagent') continue
      const thread = getSubagentConversationId(incoming)
      const previous = conversations.get(thread)
      // Resuming a thread may give it a new message-local group and position.
      // Keep its original look without mutating the cached projection.
      let block = incoming
      if (previous && !sameAssignment(previous, incoming)) {
        block = resumeBlock(incoming, previous)
        const anchor = getProcessingAnchor(incoming)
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
      byActivity.set(getProcessingAnchor(block), block)
      if (previous) counts[getSubagentState(previous)]--
      counts[getSubagentState(block)]++
      conversations.set(thread, block)
      // A thread keeps the turn of its first assignment, including later updates to its children.
      const owner = includeTurns ? assign(block, thread, id, previous, parent) : undefined
      if (block.children?.length) collect(block.children, owner?.draft.turn.id ?? id, owner)
    }
  }

  for (const message of messages) {
    if (
      includeTurns &&
      message.role === 'user' &&
      !message.runtimeGuidance &&
      !isHostActivityMessage(message)
    ) {
      userNumber++
      userTurn = message.turnId ?? message.subtaskId ?? message.id
    }
    const blocks = readSubagentConversationBlocks(message.blocks)
    if (blocks.length)
      collect(blocks, message.turnId ?? message.subtaskId ?? userTurn ?? message.id)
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
