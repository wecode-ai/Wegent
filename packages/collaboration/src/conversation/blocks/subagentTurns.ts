import { detachedSubagents, SnapshotMap } from '@wegent/chat-core/runtime-conversation-turns'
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
  // Keep the layout array shared when only live statuses change.
  blocks: SubagentBlock[]
  updates?: Map<number, SubagentBlock>
  parents?: Map<number, number>
  unlinked?: Set<number>
}

export function getTurnBlock(turn: SubagentTurn, index: number) {
  return turn.updates?.get(index) ?? turn.blocks[index]
}

type ChildTranscripts = Readonly<Record<string, { messages: WorkbenchMessage[] }>>

// Native activity events can identify the spawning agent only by its absolute path.
function nativePath(block: SubagentBlock) {
  const path = block.agentPath
  if (
    !path?.startsWith('/root/') ||
    path.endsWith('/') ||
    path.includes('//') ||
    /\/\.{1,2}(?:\/|$)/.test(path)
  )
    return
  return path
}

function parentPath(path: string) {
  return path.slice(0, path.lastIndexOf('/'))
}

type TurnDraft = { turn: SubagentTurn; matchingBlocks: number; matchingEdges: number }
type TurnEntry = { draft: TurnDraft; index: number }

type Member = {
  thread: string
  id: string
  number: number
  position: number
  parent?: Member
  historyParent?: Member
  parentId?: string
  invalidPath?: boolean
  historical?: SubagentBlock
  path?: string
  entry?: TurnEntry
  visiting?: boolean
}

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

type BranchChild = { thread: string; path?: string; anchor: string; block: SubagentBlock }
const loadedChildren = new WeakMap<WorkbenchMessage[], Map<string, BranchChild[]>>()

// Index a transcript once, at load time. The graph only reads the direct
// children at the selected path, even when other branches are added later.
function transcriptChildren(messages: WorkbenchMessage[]) {
  const cached = loadedChildren.get(messages)
  if (cached) return cached
  const latest = new Map<string, { path?: string; block: SubagentBlock }>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.blocks ?? []) {
      if (block.type !== 'subagent' || !block.agentThreadId) continue
      const path =
        nativePath(block) ?? (!block.agentPath ? latest.get(block.agentThreadId)?.path : undefined)
      // Thread-only history verifies the selected thread. Its direct spawns
      // can contain just a receiver ID, without an absolute path.
      if (path || (!block.agentPath && !block.parentToolUseId && block.toolName === 'spawnAgent'))
        latest.set(block.agentThreadId, { path, block })
    }
  }
  const branches = new Map<string, BranchChild[]>()
  for (const [thread, { path, block }] of latest) {
    const parent = path ? parentPath(path) : ''
    const siblings = branches.get(parent) ?? []
    const anchor = getProcessingAnchor(block)
    const assigned = {
      ...block,
      agentPath: path,
      assignmentGroup: siblings[0]?.anchor ?? anchor,
      assignmentIndex: siblings.length,
    }
    siblings.push({ thread, path, anchor, block: assigned })
    branches.set(parent, siblings)
  }
  loadedChildren.set(messages, branches)
  return branches
}

function directChildren(messages: WorkbenchMessage[], path?: string) {
  const branches = transcriptChildren(messages)
  const direct = branches.get('')
  const named = path ? branches.get(path) : undefined
  return named && direct ? [...named, ...direct] : named ?? direct
}

const branchAdditions = new WeakMap<
  ChildTranscripts,
  { previous: WeakRef<ChildTranscripts>; thread: string; root: ChildTranscripts }
>()

// Additions preserve every transcript already loaded. A replacement or
// removal starts a new sequence and cannot inherit the old branch index.
function branchRoot(branches: ChildTranscripts) {
  return branchAdditions.get(branches)?.root ?? branches
}

export function updateSubagentBranches<T extends { messages: WorkbenchMessage[] }>(
  current: Record<string, T> | undefined,
  thread: string,
  record: T
) {
  const exists = current && Object.hasOwn(current, thread)
  if (!record.messages.length || !transcriptChildren(record.messages).size) {
    if (!exists) return current
    const next = { ...current }
    delete next[thread]
    return next
  }
  const next = { ...current, [thread]: record }
  if (current && !exists)
    branchAdditions.set(next, { previous: new WeakRef(current), thread, root: branchRoot(current) })
  return next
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

type Hierarchy = {
  transcripts: ChildTranscripts
  pending?: ReadonlySet<string>
  members: SnapshotMap<Member>
  activities: SnapshotMap<SubagentBlock>
  size: number
  counts: ReturnType<typeof stateCounts>
  turns: Map<string, SubagentTurn>
}

// While drilling into details, fork only the newly opened branch. Conflicts
// with live records require the full precedence and ancestry resolution below.
function appendBranch(
  previous: Hierarchy,
  transcripts: ChildTranscripts,
  thread: string,
  live: Map<string, SubagentBlock>
): Hierarchy | undefined {
  const parent = previous.members.get(thread)
  if (!parent) return
  const children = directChildren(transcripts[thread].messages, parent.path)
  if (!children) return
  const members = previous.members.fork()
  const activities = previous.activities.fork()
  const counts = { ...previous.counts }
  let size = previous.size
  for (const child of children) {
    if (
      previous.pending?.has(child.anchor) ||
      members.get(child.thread) ||
      activities.get(child.anchor) ||
      live.has(child.anchor) ||
      Object.hasOwn(transcripts, child.thread)
    )
      return
    members.set(child.thread, {
      thread: child.thread,
      id: parent.id,
      number: parent.number,
      position: size++,
      path: child.path,
      parent,
      historical: child.block,
    })
    activities.set(child.anchor, child.block)
    counts[getSubagentState(child.block)]++
  }
  return {
    transcripts,
    pending: previous.pending,
    members,
    activities,
    counts,
    size,
    turns: new Map(),
  }
}

// History is immutable between detail loads. If the live topology is unchanged,
// only replace live graph nodes whose visible state changed.
function refreshTurns(previous: Hierarchy, conversations: Map<string, SubagentBlock>) {
  const turns = new Map(previous.turns)
  for (const [thread, block] of conversations) {
    const { draft, index } = previous.members.get(thread)!.entry!
    const id = draft.turn.id
    let turn = turns.get(id)!
    const old = getTurnBlock(turn, index)
    if (sameGraphMember(old, block)) continue
    if (turn === previous.turns.get(id)) {
      turn = {
        ...turn,
        graphRevision: {},
        updates: new Map(turn.updates),
        counts: { ...turn.counts },
      }
      turns.set(id, turn)
    }
    turn.updates!.set(index, block)
    turn.counts[getSubagentState(old)]--
    turn.counts[getSubagentState(block)]++
  }
  return turns
}

function assignmentSnapshot(
  groups: SiblingGroups = new Map(),
  branchMembers = new WeakMap<ChildTranscripts, SnapshotMap<Member>>()
) {
  return {
    groups,
    branchMembers,
    hierarchy: undefined as Hierarchy | undefined,
    byActivity: new Map<string, SubagentBlock>(),
    conversations: new Map<string, SubagentBlock>(),
  }
}

type AssignmentSnapshot = ReturnType<typeof assignmentSnapshot>

type DispatchRow = { blocks: ConversationBlocks; id: string; number: number }

// Text deltas often replace a message without changing any dispatch. Reuse
// the previous rows and graph when their inputs still match.
function dispatchRows(
  messages: WorkbenchMessage[],
  includeTurns: boolean,
  userNumbers: ReadonlyMap<string, number>,
  previous?: DispatchRow[]
) {
  let next: DispatchRow[] | undefined
  let count = 0
  let number = 0
  let userTurn: string | undefined
  function add(blocks: ConversationBlocks, id: string) {
    const old = previous?.[count]
    if (next || old?.blocks !== blocks || old.id !== id || old.number !== number) {
      next ??= previous?.slice(0, count) ?? []
      next.push({ blocks, id, number })
    }
    count++
  }
  const orphans = detachedSubagents(messages)
  let cursor = 0
  let index = 0
  function addDetached() {
    while (orphans?.[cursor]?.index === index) {
      const { blocks, turnId } = orphans[cursor++]
      const projected = readSubagentConversationBlocks(blocks)
      if (projected.length) add(projected, turnId)
    }
  }
  for (const message of messages) {
    if (orphans) addDetached()
    index++
    if (message.role === 'user' && !message.runtimeGuidance && !isHostActivityMessage(message)) {
      if (includeTurns) number = userNumbers.get(message.id) ?? number + 1
      userTurn = message.turnId ?? message.subtaskId ?? message.id
    }
    const blocks = readSubagentConversationBlocks(message.blocks)
    if (blocks.length) add(blocks, message.turnId ?? message.subtaskId ?? userTurn ?? message.id)
  }
  if (orphans) addDetached()
  return next ?? (previous?.length === count ? previous : (previous?.slice(0, count) ?? []))
}

// Keep the avatar context stable across unrelated streaming updates in this pane.
export function createSubagentCollector() {
  let prior:
    | {
        rows: DispatchRow[]
        includeTurns: boolean
        childTranscripts?: ChildTranscripts
        detailId?: string | null
        result: ReturnType<typeof collectSubagentConversations>
      }
    | undefined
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
    paneKey?: string,
    childTranscripts?: ChildTranscripts,
    detailId?: string | null
  ) => {
    if (scope !== paneKey) {
      prior = undefined
      scope = paneKey
      history = undefined
      last = undefined
      previousTurns = undefined
    }
    const navigationChanged = includeTurns && items !== navigation
    if (navigationChanged) {
      prior = undefined
      navigation = items
      turnNumbers.clear()
      userNumbers.clear()
      for (const item of items ?? []) {
        if (item.turnId && !turnNumbers.has(item.turnId))
          turnNumbers.set(item.turnId, item.turnIndex + 1)
        userNumbers.set(item.userMessageId ?? item.id, item.turnIndex + 1)
      }
    }
    const rows = dispatchRows(messages, includeTurns, userNumbers, prior?.rows)
    if (
      prior &&
      prior.rows === rows &&
      prior.includeTurns === includeTurns &&
      prior.childTranscripts === childTranscripts &&
      prior.detailId === detailId
    )
      return prior.result
    const current = assignmentSnapshot(history?.groups, history?.branchMembers)
    const result = collectSubagentConversations(
      rows,
      includeTurns,
      current,
      history,
      turnNumbers,
      navigationChanged,
      last,
      previousTurns,
      childTranscripts,
      detailId
    )
    if (current.hierarchy && current.hierarchy.members !== history?.hierarchy?.members)
      current.branchMembers.set(branchRoot(current.hierarchy.transcripts), current.hierarchy.members)
    prior = { rows, includeTurns, childTranscripts, detailId, result }
    history = current
    last = result.resumed
    previousTurns = result.turnsById
    return result
  }
}

function collectSubagentConversations(
  rows: DispatchRow[],
  includeTurns: boolean,
  current: AssignmentSnapshot,
  history: AssignmentSnapshot | undefined,
  turnNumbers: ReadonlyMap<string, number>,
  navigationChanged: boolean,
  last?: ResumedAssignments,
  previousTurns?: ReadonlyMap<string, SubagentTurn>,
  childTranscripts?: ChildTranscripts,
  detailId?: string | null
) {
  let resumed: Map<string, Assignment> | undefined
  let unchanged = true
  const { byActivity, conversations, groups } = current
  const drafts = new Map<string, TurnDraft>()
  const members = new Map<string, Member>()
  const cached = history?.hierarchy
  // Hidden panes omit transcripts, but pending branch loads can still finish.
  const restored =
    !cached && childTranscripts ? current.branchMembers.get(branchRoot(childTranscripts)) : undefined
  const addition = childTranscripts && branchAdditions.get(childTranscripts)
  let compatible =
    !navigationChanged &&
    !!cached &&
    (cached.transcripts === childTranscripts || addition?.previous.deref() === cached.transcripts)
  const turnOrder = new Map<string, number>()
  const indexMembers = includeTurns || !!childTranscripts
  const owners = new Map<string, Member | null>()
  let aliases: Map<string, Member | null> | undefined
  let pendingParents: Member[] | undefined
  const loaded: { member: Member; path?: string; messages: WorkbenchMessage[] }[] = []
  const counts = stateCounts()
  const revision = Symbol()
  let activeGroups = 0
  let userNumber = 0
  let lastNumber = 0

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
    // Navigation invalidates turn layout, but a resumed thread keeps its
    // original artwork even when its first live dispatch has another anchor.
    const prior =
      restored?.get(thread)?.historical ??
      history?.conversations.get(thread) ??
      cached?.members.get(thread)?.historical ??
      history?.byActivity.get(anchor)
    if (prior && (prior.assignmentGroup === slots.group || prior.agentThreadId === thread)) {
      if (prior.assignmentIndex !== undefined && prior.assignmentIndex >= slots.next)
        slots.next = prior.assignmentIndex + 1
      return prior
    }
    return { assignmentGroup: slots.group, assignmentIndex: slots.next++ }
  }

  function indexOwner(index: Map<string, Member | null>, key: string, member: Member) {
    const known = index.get(key)
    index.set(key, known === undefined || known === member ? member : null)
  }

  function indexPath(member: Member, path?: string) {
    if (path) indexOwner(owners, path, member)
    if (childTranscripts && Object.hasOwn(childTranscripts, member.thread)) {
      const { messages } = childTranscripts[member.thread]
      if (messages.length) loaded.push({ member, path, messages })
    }
  }

  function register(thread: string, path: string | undefined, id: string, parent?: Member) {
    let member = members.get(thread)
    if (!member) {
      member = { thread, id, number: userNumber, position: members.size }
      if (!path && childTranscripts) indexPath(member)
      if (includeTurns && !turnOrder.has(id)) turnOrder.set(id, userNumber)
      members.set(thread, member)
    }
    member.parent ??= parent
    if (path && !member.path) {
      member.path = path
      indexPath(member, path)
    }
    return member
  }

  function assign(member: Member, parent?: TurnEntry) {
    const id = parent?.draft.turn.id ?? member.id
    let draft = drafts.get(id)
    if (!draft) {
      draft = {
        turn: { id, number: 0, graphRevision: {}, blocks: [], counts: stateCounts() },
        matchingBlocks: 0,
        matchingEdges: 0,
      }
      drafts.set(id, draft)
    }
    const { turn } = draft
    const index = turn.blocks.length
    member.entry = { draft, index }
    // Missing ancestors occupy a layout slot but must not imply a hub edge.
    if (parent) {
      turn.parents ??= new Map()
      turn.parents.set(index, parent.index)
      if (previousTurns?.get(id)?.parents?.get(index) === parent.index) draft.matchingEdges++
    } else if (
      member.parentId ||
      (member.path ? parentPath(member.path) !== '/root' : member.invalidPath)
    ) {
      turn.unlinked ??= new Set()
      turn.unlinked.add(index)
    }
    const block = member.historical ?? conversations.get(member.thread)!
    const prior = previousTurns?.get(id)
    const cached = prior && getTurnBlock(prior, index)
    if (
      cached &&
      !!turn.unlinked?.has(index) === !!prior?.unlinked?.has(index) &&
      sameGraphMember(block, cached)
    )
      draft.matchingBlocks++
    turn.blocks.push(block)
    turn.counts[getSubagentState(block)]++
  }

  function childGroup(block: SubagentBlock) {
    return 'parent:' + block.assignmentIndex + ':' + block.assignmentGroup
  }

  function collect(
    blocks: SubagentBlock['children'],
    id: string,
    parent?: Member,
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
      if (compatible && !history!.byActivity.has(anchor)) compatible = false
      const duplicate = indexMembers && byActivity.get(anchor)
      if (duplicate && getSubagentConversationId(duplicate) !== thread) {
        aliases ??= new Map()
        aliases.set(anchor, null)
      }
      byActivity.set(anchor, block)
      if (previous) counts[getSubagentState(previous)]--
      counts[getSubagentState(block)]++
      conversations.set(thread, block)
      const owner = indexMembers ? register(thread, nativePath(incoming), id, parent) : undefined
      if (owner) {
        if (anchor !== incoming.id) {
          aliases ??= new Map()
          indexOwner(aliases, incoming.id, owner)
        }
        if (!owner.parent && !owner.parentId && incoming.parentToolUseId) {
          owner.parentId = incoming.parentToolUseId
          pendingParents ??= []
          pendingParents.push(owner)
        }
        if (incoming.agentPath && !owner.path) owner.invalidPath = true
      }
      if (block.children?.length) collect(block.children, id, owner, childGroup(block))
    }
  }

  for (const row of rows) {
    userNumber = row.number
    collect(row.blocks, row.id)
  }

  // Message-local nesting cannot see a parent delivered in another message.
  if (pendingParents)
    for (const member of pendingParents) {
      const ref = member.parentId!
      const block = byActivity.get(ref)
      const direct = block && members.get(getSubagentConversationId(block))
      const alias = aliases?.get(ref)
      if (alias === null || (alias && direct && direct !== alias)) continue
      member.parent ??= direct ?? alias
    }

  if (
    compatible &&
    cached &&
    history &&
    byActivity.size === history.byActivity.size &&
    conversations.size === history.conversations.size
  ) {
    for (const [thread, member] of members) {
      const old = cached.members.get(thread)
      if (
        !old ||
        old.historical ||
        member.path !== old.path ||
        member.parentId !== old.parentId ||
        member.invalidPath !== old.invalidPath ||
        member.id !== old.id ||
        member.position !== old.position ||
        member.parent?.thread !== old.parent?.thread ||
        (includeTurns && member.number !== old.number)
      ) {
        compatible = false
        break
      }
    }
  } else compatible = false

  let turnsById = new Map<string, SubagentTurn>()
  // The detail view still needs the index, but it never displays the graph.
  const needsGraph = (hierarchy?: Hierarchy) =>
    includeTurns && !(detailId && (byActivity.has(detailId) || hierarchy?.activities.get(detailId)))
  if (compatible && cached) {
    if (childTranscripts === cached.transcripts) {
      if (!needsGraph(cached)) current.hierarchy = cached
      else if (cached.turns.size) {
        turnsById = refreshTurns(cached, conversations)
        current.hierarchy = { ...cached, turns: turnsById }
      }
    } else if (addition && childTranscripts && !needsGraph(cached)) {
      current.hierarchy = appendBranch(cached, childTranscripts, addition.thread, byActivity)
    }
  }
  if (!current.hierarchy) {
    if (loaded.length && childTranscripts) {
      const activities = new Map<string, SubagentBlock>()
      const extra = stateCounts()
      // Only a thread's own, already loaded history can supplement its direct
      // children. A live update supplies state even if it lacks a path.
      for (const { member, path, messages } of loaded) {
        for (const child of directChildren(messages, path) ?? []) {
          const { thread, anchor, block } = child
          if (thread === member.thread) continue
          const live = members.get(thread)
          if (live) {
            if (
              !live.path &&
              (!live.parentId ||
                live.parent === member ||
                (member.historical &&
                  activities.get(live.parentId) === member.historical &&
                  !aliases?.has(live.parentId))) &&
              !live.historyParent &&
              (!live.parent || live.parent === member)
            ) {
              live.historyParent = member
              if (child.path) indexPath(live, child.path)
            }
            continue
          }
          if (byActivity.has(anchor) || activities.has(anchor)) continue
          const entry = register(thread, child.path, member.id, member)
          entry.historical = block
          activities.set(anchor, block)
          extra[getSubagentState(block)]++
        }
      }
      current.hierarchy = {
        transcripts: childTranscripts,
        pending: pendingParents && new Set(pendingParents.map(member => member.parentId!)),
        members: new SnapshotMap(members),
        activities: new SnapshotMap(activities),
        size: activities.size,
        counts: extra,
        turns: turnsById,
      }
    }

    if (pendingParents && current.hierarchy) {
      for (const member of pendingParents) {
        const block = current.hierarchy.activities.get(member.parentId!)
        if (block && !aliases?.has(member.parentId!))
          member.historyParent = members.get(getSubagentConversationId(block))
      }
    }
    if (needsGraph(current.hierarchy)) {
      // Insert ancestors first, regardless of delivery order. Explicit nesting
      // takes precedence over inferred paths, and ambiguous paths stay unlinked.
      const chain: Member[] = []
      for (const member of members.values()) {
        let node: Member | undefined = member
        while (node && !node.entry && !node.visiting) {
          node.visiting = true
          chain.push(node)
          node =
            node.parent ??
            node.historyParent ??
            (!node.parentId && node.path
              ? (owners.get(parentPath(node.path)) ?? undefined)
              : undefined)
        }
        let parent = node?.entry
        while (chain.length) {
          const child = chain.pop()!
          assign(child, parent)
          parent = child.entry
        }
      }
    }
  }
  const supplemental = current.hierarchy
  if (supplemental) {
    for (const key of Object.keys(counts) as (keyof typeof counts)[])
      counts[key] += supplemental.counts[key]
  }

  // Streaming deltas reuse the same groups. Prune only when a group left the transcript.
  if (activeGroups < groups.size) {
    for (const [key, slots] of groups) {
      if (slots.seen !== revision) groups.delete(key)
    }
  }

  function getActivity(activityId: string) {
    return byActivity.get(activityId) ?? supplemental?.activities.get(activityId)
  }

  function focusTarget(activityId: string) {
    if (!turnsById.size) return
    const block = getActivity(activityId)
    if (!block) return
    const thread = getSubagentConversationId(block)
    const assignment = (supplemental?.members ?? members).get(thread)?.entry
    if (!assignment) return
    const {
      draft: { turn },
      index,
    } = assignment
    return {
      turnId: turn.id,
      activityId: getProcessingAnchor(getTurnBlock(turnsById.get(turn.id)!, index)),
    }
  }

  // Ancestor insertion must not reorder unrelated turns.
  if (drafts.size)
    for (const [id, number] of turnOrder) {
      const draft = drafts.get(id)
      if (!draft) continue
      const { turn, matchingEdges, matchingBlocks } = draft
      lastNumber = turnNumbers.get(id) ?? Math.max(number, lastNumber + 1)
      turn.number = lastNumber
      const cached = previousTurns?.get(turn.id)
      const sameEdges =
        matchingEdges === (turn.parents?.size ?? 0) &&
        matchingEdges === (cached?.parents?.size ?? 0)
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
    total: conversations.size + (supplemental?.size ?? 0),
    getActivity,
    turnsById,
    turns: Array.from(turnsById.values()).reverse(),
    focusTarget,
  }
}
