import BTree from 'sorted-btree'
import { rebindUploadPreviews } from './mobileUploadPreview'
import { activeMessage, applyActivityDelta, unboundLocalPrompt } from './messageActivity'
import { UserMessageIndex, userMessageIndex, userMessageIndices } from './editableGuidance'
import { retainPendingMobileUserInput } from './requestUserInput'
import {
  indexMessages,
  ItemRows,
  replaceStreamRow,
  retainGeneratedImages,
  sameMessageTurn,
  sameNativeSession,
  type InFlightRows,
} from './transcriptRows'
import {
  appendedDisplayId,
  displayItems,
  sameDisplayOrder,
  withDisplayItems,
} from './mobileDisplayItems'
import type { JoinedReply } from './runtimeTranscript'
import { hasTextGap, recoverInterruptedText } from './mobileMessageFields'
import { fileChangesFromBlocks } from './mobileFileChanges'
import {
  blockPosition,
  childBlockIds,
  mobileSubagentSummary,
  nativeAgentForRow,
  retainSubagentRows,
  topLevelBlock,
} from './mobileSubagents'
import { mobileAssistantViewId } from './mobileGuidance'
import { stripCodexUiDirectives } from '../../../packages/chat-core/src/codex-directives'
import { idField, recordField } from '../../../packages/chat-core/src/response-api-decoder'
import {
  createResponseApiStreamState,
  emitResponseApiEvent,
} from '../../../packages/chat-core/src/response-api-stream'
import type { ChatChunkPayload } from '../../../packages/chat-core/src/runtime-stream-types'
import type { ProcessingBlock } from '../../../packages/chat-core/src/runtime-conversation'
import type { ChatBlockStatus, ChatMessage, ChatProcessingBlock } from '@/types/runtime'
import {
  hasFullBlockText,
  isActiveStatus,
  isTerminalBlockStatus,
  mergeToolSnapshot,
  sameNativeSubagent,
} from './mobileProcessingBlocks'
import { commandExecutionPayload } from '../../../packages/chat-core/src/command-execution'
import { insertMissingOrderedEntries } from '../../../packages/chat-core/src/ordered-conversation-entries'

export { sameMessageTurn }

interface TurnSlots {
  firstUser?: number
  lastUser?: number
  assistants: number[]
  earlierItems?: ItemRows<true>
}

// Text updates replace a row without moving it. A new order (including a
// guidance split or late user binding) owns a new index.
const positions = new WeakMap<
  ChatMessage[],
  {
    users: Map<string, number>
    turns: BTree<string, TurnSlots>
  }
>()

function streamPositions(messages: ChatMessage[]) {
  const previous = positions.get(messages)
  if (previous) return previous
  const { index, add } = positionBuilder()
  messages.forEach(add)
  positions.set(messages, index)
  return index
}

// A receipt can supply omitted attachments after history or a live steer won the race.
// An explicit empty array is authoritative. The turn and visible blocks do not change.
export function completeReceiptAttachments(state: ChatMessage[], receipt: ChatMessage) {
  const index = userMessageIndex(state).position(receipt.id)
  if (index === undefined) return state
  const row = state[index]!
  if (
    row.attachments !== undefined ||
    Boolean(row.runtimeGuidance) !== Boolean(receipt.runtimeGuidance) ||
    (row.runtimeGuidance ? row.status !== 'completed' : !row.subtaskId && !row.turnId)
  )
    return state
  const next = replaceStreamRow(state, index, withUploadPreviews(receipt, row))
  const previous = positions.get(state)
  if (previous) positions.set(next, previous)
  retainSubagentRows(state, next, index)
  retainPendingMobileUserInput(state, next)
  return applyActivityDelta(state, next, 0)
}

function positionBuilder() {
  const users = new Map<string, number>()
  const turns = new BTree<string, TurnSlots>()
  function add({ role, id, subtaskId, sessionOffset }: ChatMessage, index: number) {
    if (sessionOffset) return
    if (role === 'user' && !users.has(id)) users.set(id, index)
    if (!subtaskId) return
    let slots = turns.get(subtaskId)
    if (!slots) {
      slots = { assistants: [] }
      turns.set(subtaskId, slots)
    }
    if (role === 'user') {
      slots.firstUser ??= index
      slots.lastUser = index
    } else if (role === 'assistant') slots.assistants.push(index)
  }
  return { index: { users, turns }, add }
}

// Only completed assistant rows disappear. Compact once and update shifted
// offsets in the same pass without re-resolving every answered question.
function removeCompletedRows(messages: ChatMessage[], removed: ReadonlySet<number>) {
  const { index, add } = positionBuilder()
  const guidance = new UserMessageIndex()
  const next: ChatMessage[] = []
  messages.forEach((message, i) => {
    if (removed.has(i)) return
    add(message, next.length)
    guidance.add(message, next.length)
    next.push(message)
  })
  positions.set(next, index)
  userMessageIndices.set(next, guidance)
  return applyActivityDelta(messages, next, 0)
}

// The newest segment receives unclaimed items. Only earlier segments need
// an ownership index. Preserve first-match semantics for repeated item IDs.
function earlierItems(messages: ChatMessage[], turn: TurnSlots, current: number) {
  if (turn.earlierItems) return turn.earlierItems
  const owners = new ItemRows<true>()
  for (const index of turn.assistants) {
    if (index === current) continue
    for (const id of itemIds(messages[index]!)) owners.set(id, index, true)
  }
  turn.earlierItems = owners
  return owners
}

function itemIds(message: ChatMessage) {
  const ids = new Set<string>()
  for (const item of message.runtimeDisplayItems ?? []) ids.add(item.id)
  for (const block of message.blocks ?? []) ids.add(block.id)
  for (const id of childBlockIds(message.blocks)) ids.add(id)
  return ids
}

function updateOwners(
  owners: ItemRows<true>,
  index: number,
  before: ChatMessage,
  after: ChatMessage
) {
  const added = appendedDisplayId(before.runtimeDisplayItems, after.runtimeDisplayItems)
  if (added) {
    const updated = owners.clone()
    updated.set(added, index, true)
    return updated
  }
  const previous = itemIds(before)
  const next = itemIds(after)
  let updated: ItemRows<true> | undefined
  for (const id of previous) {
    if (!next.has(id)) (updated ??= owners.clone()).set(id, index, undefined)
  }
  for (const id of next) {
    if (!previous.has(id)) (updated ??= owners.clone()).set(id, index, true)
  }
  return updated
}

// A native page can start at a steer. It belongs after the opening user,
// while an existing ordinary user already owns the start of the turn.
function openingSlot(state: ChatMessage[], turn: TurnSlots) {
  const first = turn.firstUser
  const reply = turn.assistants[0]
  if (first === undefined || (reply !== undefined && reply < first)) return reply
  return state[first]?.runtimeGuidance ? first : undefined
}

// A queued send or asynchronous answer may be acknowledged after its reply.
export function insertStreamUser(state: ChatMessage[], user: ChatMessage) {
  const users = userMessageIndex(state)
  const index = users.position(user.id)
  if (index !== undefined) {
    // A buffered send can replay after its native item. Keep the native identity and order.
    const current = state[index]!
    if (Boolean(user.runtimeGuidance) !== Boolean(current.runtimeGuidance)) return state
    const row = withUploadPreviews(user, current)
    const questionReplies = row.questionReplies ?? user.questionReplies
    if (row === current && questionReplies === current.questionReplies) return state
    const next = state.slice()
    next[index] = row.questionReplies === questionReplies ? row : { ...row, questionReplies }
    return next
  }
  const reply = users.reply(user.id)
  if (reply === undefined) return [...state, user]
  const subtaskId = state[reply]!.subtaskId!
  const turn = streamPositions(state).turns.get(subtaskId)!
  // A continuation can repeat the client ID of a different, already bound user.
  const slot = openingSlot(state, turn)
  if (slot === undefined) return [...state, user]
  const next = state.slice()
  next.splice(slot, 0, { ...user, subtaskId, turnId: subtaskId })
  return next
}

export function bindStreamUser(
  state: ChatMessage[],
  identity: { subtaskId: string; clientUserMessageId?: string }
): ChatMessage[] {
  if (!identity.clientUserMessageId) return state
  const { users, turns } = streamPositions(state)
  const userIndex = users.get(identity.clientUserMessageId)
  if (userIndex === undefined) return state
  // A continuation can echo its originating client ID without owning that user.
  const boundTurn = state[userIndex].turnId ?? state[userIndex].subtaskId
  if (boundTurn && boundTurn !== identity.subtaskId) return state
  const turn = turns.get(identity.subtaskId)
  const slot = turn && !state[userIndex].runtimeGuidance ? openingSlot(state, turn) : undefined
  const target = slot === undefined ? userIndex : Math.min(userIndex, slot)
  if (
    target === userIndex &&
    state[userIndex].subtaskId === identity.subtaskId &&
    state[userIndex].turnId === identity.subtaskId
  )
    return state
  const user = { ...state[userIndex], subtaskId: identity.subtaskId, turnId: identity.subtaskId }
  const next = state.slice()
  if (target === userIndex) next[userIndex] = user
  else {
    next.splice(userIndex, 1)
    next.splice(target, 0, user)
  }
  return next
}

function prependReplyItems(earlier: ChatMessage, live: ChatMessage, boundary: JoinedReply) {
  // A stream can append, settle or discard its suffix while the older read is pending.
  const suffix = displayItems(live)
  const seen = new Set(suffix.map(item => item.id))
  const prefix = displayItems(earlier).filter(
    item => !boundary.previousItems.has(item.id) && !seen.has(item.id)
  )
  const ids = new Set(prefix.filter(item => item.type === 'block').map(item => item.id))
  const added = earlier.blocks?.filter(block => ids.has(block.id))
  const blocks = added?.length ? [...added, ...(live.blocks ?? [])] : live.blocks
  // Fold distinct edit blocks once, preserving a newer turn-level summary
  // when the earlier page only supplied prose or tools.
  const combined =
    added?.some(block => block.type === 'file_changes') &&
    live.blocks?.some(block => block.type === 'file_changes')
      ? fileChangesFromBlocks(blocks)
      : undefined
  return {
    ...live,
    id: earlier.id,
    runtimeGuidanceContinuation: earlier.runtimeGuidanceContinuation,
    runtimeClientUserMessageId:
      earlier.runtimeClientUserMessageId ?? live.runtimeClientUserMessageId,
    fileChanges: combined ?? live.fileChanges ?? earlier.fileChanges,
    ...(prefix.length && withDisplayItems([...prefix, ...suffix])),
    blocks,
  }
}

export function uniqueMessages(
  messages: ChatMessage[],
  newer?: ChatMessage[],
  boundary?: JoinedReply
): ChatMessage[] {
  const indexed = indexMessages(messages, topLevelBlock)
  // Only index the incoming page. The current list already has unique IDs.
  if (!newer || !indexed.size) return newer ?? [...indexed.values()]
  const reply = boundary && indexed.get(boundary.targetId)
  let moved: Set<number> | undefined
  let tail = newer
  for (let i = 0; i < newer.length && indexed.size; i++) {
    const row = newer[i]
    const join = row.id === boundary?.sourceId ? boundary : undefined
    const previous = indexed.get(join?.targetId ?? row.id)
    if (!previous) continue
    // A receipt can precede the page containing the opening question. Keep
    // its accepted content in the native slot, before any intervening guidance.
    if (
      row.role === 'user' &&
      previous.role === 'user' &&
      !row.runtimeGuidance &&
      !previous.runtimeGuidance &&
      ((reply?.runtimeClientUserMessageId === row.id && sameMessageTurn(previous, reply)) ||
        (row.pendingDelivery !== undefined && previous.runtimeItemId && previous.subtaskId)) &&
      (sameMessageTurn(row, previous) || (!row.subtaskId && !row.turnId && !previous.sessionOffset))
    ) {
      indexed.set(row.id, {
        ...row,
        subtaskId: previous.subtaskId,
        turnId: previous.turnId,
        runtimeItemId: previous.runtimeItemId,
        attachments: row.attachments ?? previous.attachments,
      })
      moved ??= new Set()
      moved.add(i)
      continue
    }
    indexed.delete(previous.id)
    let merged = row
    if (
      row.role === 'assistant' &&
      previous.role === 'assistant' &&
      sameMessageTurn(row, previous)
    ) {
      merged = recoverProcessingBlocks(
        previous,
        retainGeneratedImages(previous, row, topLevelBlock),
        'retained'
      )
      if (join) merged = prependReplyItems(previous, merged, join)
    }
    if (!join && !merged.attachments && previous.attachments)
      merged = { ...merged, attachments: previous.attachments }
    if (merged !== row) {
      if (tail === newer) tail = newer.slice()
      tail[i] = merged
    }
  }
  if (moved) tail = tail.filter((_, index) => !moved.has(index))
  return indexed.size ? [...indexed.values()].concat(tail) : tail
}

export interface InterruptedRow {
  positions: Map<string, number>
  blocks: Map<string, ChatProcessingBlock>
}

function preserveLiveProgress(live: ChatMessage, next: ChatMessage, recovery?: InterruptedRow) {
  const current = live.runtimeDisplayItems ?? []
  const items = next.runtimeDisplayItems ?? []
  const positions = recovery?.positions ?? new Map(current.map((item, index) => [item.id, index]))
  let shared = -1
  let recoveredText = false
  const snapshot = items.map(item => {
    const position = positions.get(item.id)
    const prior = position === undefined ? undefined : current[position]
    if (position !== undefined) shared = Math.max(shared, position)
    if (item.type !== 'assistant_text' || prior?.type !== 'assistant_text') return item
    const restored = recoverInterruptedText(prior, item)
    if (restored) {
      if (restored !== item) recoveredText = true
      return restored
    }
    return !recovery && prior.content.startsWith(item.content) ? prior : item
  })
  const existing = recovery?.blocks ?? new Map(live.blocks?.map(block => [block.id, block]))
  const agents = new Set<string>()
  let recoveredBlock = false
  const blocks = (next.blocks ?? []).map(block => {
    if (block.type === 'subagent') {
      agents.add(block.id)
      return block
    }
    const local = existing.get(block.id)
    if (
      (block.type === 'text' || block.type === 'plan') &&
      local?.type === block.type &&
      !block.parentToolUseId &&
      !local.parentToolUseId &&
      isActiveStatus(block.status)
    ) {
      const restored = block.type === 'text' ? recoverInterruptedText(local, block) : undefined
      if (restored && restored !== block) {
        recoveredBlock = true
        return restored
      }
      // A continuous read can trail the next native delta's character offset.
      // A reconnect, replacement or truncated tail cannot prove that prefix.
      if (
        !recovery &&
        !restored &&
        local.content.length > block.content.length &&
        hasFullBlockText(local) &&
        hasFullBlockText(block) &&
        local.content.startsWith(block.content)
      )
        return local
    }
    if (recovery) return block
    return local?.type === block.type &&
      isTerminalBlockStatus(local.status) &&
      isActiveStatus(block.status)
      ? local
      : block
  })
  if (recovery) {
    if (recoveredText) next = { ...next, ...withDisplayItems(snapshot) }
    return recoveredBlock ? { ...next, blocks } : next
  }
  // Distinct items may start with the same words. Only shared identities
  // establish coverage. Explicit replacements are applied by the event reducer.
  let tail = current.slice(shared + 1)
  // A restored parent already owns these items. A second flat copy would
  // override a canonical child or attach it to a replacement agent.
  if (agents.size)
    tail = tail.filter(item => {
      const parent = existing.get(item.id)?.parentToolUseId
      return !parent || !agents.has(parent)
    })
  const ordered = snapshot.concat(tail)
  const tailIds = new Set(tail.map(item => item.id))
  const extra = live.blocks?.filter(block => tailIds.has(block.id)) ?? []
  if (!items.length && next.content && !live.content.startsWith(next.content)) return next
  return {
    ...next,
    ...(ordered.length && (current.length || next.content)
      ? withDisplayItems(ordered)
      : { content: live.content || next.content }),
    ...(blocks.length || extra.length ? { blocks: blocks.concat(extra) } : {}),
    status: 'streaming' as const,
  }
}

export type CommandExits = Map<
  string,
  Map<string, { message: ChatMessage; block: ChatProcessingBlock }>
>

function recoverProcessingBlocks(
  live: ChatMessage | undefined,
  next: ChatMessage,
  page: 'latest' | 'retained',
  exits?: CommandExits,
  inFlight?: InFlightRows
) {
  if (!next.blocks?.length) return next
  const commands = next.subtaskId && exits?.get(next.subtaskId)
  if (!live?.blocks?.length && !commands) return next
  let blocks: ChatMessage['blocks']
  for (const [index, block] of next.blocks.entries()) {
    if (block.type === 'tool' && !block.parentToolUseId && isActiveStatus(block.status)) {
      const source = commands && commands.get(block.id)
      let exited = source && sameMessageTurn(source.message, next) ? source.block : undefined
      if (!exits && live?.blocks) exited = topLevelBlock(live.blocks, block.id)
      if (
        exited?.type !== 'tool' ||
        !isTerminalBlockStatus(exited.status) ||
        !commandExecutionPayload(exited)
      )
        continue
      const merged = mergeToolSnapshot(exited, block)
      if (merged === block) continue
      blocks ??= next.blocks.slice()
      blocks[index] = merged
      continue
    }
    // A latest page can contain just the parent while the next child
    // event has neither its original content nor a parent ID.
    if (!live || page === 'retained' || block.type !== 'subagent' || !block.agentThreadId) continue
    if (
      block.children?.length &&
      (isTerminalBlockStatus(block.status) || !sameNativeSession(live, next))
    )
      continue
    const prior = nativeAgentForRow(live, block)
    if (!prior) continue
    // A completed agent may still be waiting for the final child update.
    // Keep progress already accepted by the live reducer without reopening the agent.
    let children = block.children?.length ? undefined : prior.children
    if (inFlight && next.subtaskId && block.status === 'done' && next.status !== 'failed') {
      const { messages, positions } = inFlight
      const slot =
        positions.get(next.id) ??
        streamAssistantTarget(messages, { subtaskId: next.subtaskId, itemId: block.id }).index
      const row = messages[slot]
      if (row && sameNativeSession(row, next) && sameMessageTurn(row, next))
        children = nativeAgentForRow(row, block)?.children ?? children
    }
    const settled = isTerminalBlockStatus(prior.status) && isActiveStatus(block.status)
    if (!children?.length && !settled) continue
    blocks ??= next.blocks.slice()
    blocks[index] = {
      ...block,
      ...(children && { children }),
      ...(settled && {
        status: prior.status,
        agentStatus: prior.agentStatus,
        completedAt: prior.completedAt,
        durationMs: prior.durationMs,
      }),
    }
  }
  return blocks ? { ...next, blocks } : next
}

// Either the native page or the local send may arrive first. The page owns
// the user and its turn. Only the matching phone preview can come from the send.
function withUploadPreviews(local: Pick<ChatMessage, 'attachments'>, user: ChatMessage) {
  if (!local.attachments?.length || user.role !== 'user') return user
  const attachments = user.attachments
    ? rebindUploadPreviews(local.attachments, user.attachments)
    : local.attachments
  return attachments === user.attachments ? user : { ...user, attachments }
}

export interface SplitReply {
  offset: number
  client: string
  prompt?: ChatMessage
}

export function mergeLatestMessages(
  state: ChatMessage[],
  snapshot: ChatMessage[],
  {
    running,
    recovery,
    splitReply,
    missingInputs,
    commandExits,
    inFlight,
    beforeLive,
  }: {
    running?: boolean
    recovery?: ReadonlyMap<ChatMessage, InterruptedRow>
    splitReply?: SplitReply
    missingInputs?: ReadonlyMap<string, string>
    commandExits?: CommandExits
    inFlight?: InFlightRows
    beforeLive?: boolean
  }
): ChatMessage[] {
  const merged = beforeLive ? new Map<string, ChatMessage>() : indexMessages(state, topLevelBlock)
  const page = uniqueMessages(snapshot).map(next => {
    const prior = merged.get(next.id)
    if (prior?.role === 'user' && next.role === 'user') return withUploadPreviews(prior, next)
    if (next.role !== 'assistant') return next
    const live = prior?.role === 'assistant' && sameMessageTurn(prior, next) ? prior : undefined
    const active = running && (next.status === 'pending' || next.status === 'streaming')
    // A late command exit is independent of the already completed reply.
    if (active && live && (live.status === 'completed' || live.status === 'failed'))
      return recoverProcessingBlocks(next, live, 'retained')
    next = recoverProcessingBlocks(live, next, 'latest', commandExits, inFlight)
    if (!live) return next
    if (active) {
      // Across a gap only positioned text beyond a matching page can survive.
      // hydrateRuntimeTranscript then replays events received during the read.
      const interrupted = recovery?.get(live)
      if (live.status === 'streaming' && (!recovery || interrupted))
        return preserveLiveProgress(live, next, interrupted)
    }
    return next
  })
  if (splitReply) {
    const { offset, client, prompt } = splitReply
    const reply = page[offset]!
    if (!reply.runtimeClientUserMessageId)
      page[offset] = { ...reply, runtimeClientUserMessageId: client }
    if (prompt) page.unshift(prompt)
  }
  if (!state.length) return page.length ? page : state
  const canonicalIds = new Set(page.map(message => message.id))
  let canonical = page
  for (const [index, message] of page.entries()) {
    // A reply can arrive before the native user or the first live event.
    const turn = message.subtaskId
    const id = (turn && missingInputs?.get(turn)) ?? message.runtimeClientUserMessageId
    if (
      message.role === 'assistant' &&
      turn &&
      id &&
      !message.sessionOffset &&
      !canonicalIds.has(id)
    ) {
      if (beforeLive && !merged.size) indexMessages(state, topLevelBlock, merged)
      const user = merged.get(id)
      if (
        user?.role === 'user' &&
        !user.sessionOffset &&
        !user.runtimeGuidance &&
        (sameMessageTurn(user, message) || unboundLocalPrompt(user))
      ) {
        if (canonical === page) canonical = page.slice(0, index)
        const previous = canonical.at(-1)
        const steer = previous?.runtimeGuidance && sameMessageTurn(previous, message)
        const prompt = user.subtaskId ? user : { ...user, turnId: turn, subtaskId: turn }
        if (steer) canonical.splice(canonical.length - 1, 0, prompt)
        else canonical.push(prompt)
        canonicalIds.add(id)
      }
    }
    if (canonical !== page) canonical.push(message)
  }
  if (beforeLive) {
    if (!canonical.length) return state
    const moved = canonical !== page || splitReply?.prompt
    return canonical.concat(moved ? state.filter(row => !canonicalIds.has(row.id)) : state)
  }
  const ordered = insertSnapshotEntries(state, canonical, canonicalIds, merged)
  indexMessages(canonical, topLevelBlock, merged)
  let canonicalIndex = 0
  // Keep cached neighbors in place, then correct the snapshot-owned slots to native order.
  return ordered.map(message => {
    const id = canonicalIds.has(message.id) ? canonical[canonicalIndex++].id : message.id
    return merged.get(id)!
  })
}

// A running page may omit an already displayed autonomous continuation.
// Anchor the first new user after settled output, before any pending local send.
function insertSnapshotEntries(
  state: ChatMessage[],
  canonical: ChatMessage[],
  canonicalIds: ReadonlySet<string>,
  local: ReadonlyMap<string, ChatMessage>
) {
  const overlap = state.findLastIndex(message => canonicalIds.has(message.id))
  // The subscription may deliver the first reply before the initial question page.
  const question = canonical.at(-1)
  if (
    overlap < 0 &&
    state.some(
      m =>
        m.role === 'assistant' &&
        (m.status === 'streaming' ||
          (question?.role === 'user' && question.subtaskId && m.subtaskId === question.subtaskId))
    )
  ) {
    return [...canonical, ...state]
  }
  if (overlap < 0 || overlap === state.length - 1)
    return insertMissingOrderedEntries(state, canonical)

  let end = overlap + 1
  while (
    end < state.length &&
    state[end].role === 'assistant' &&
    (state[end].status === 'completed' || state[end].status === 'failed')
  )
    end++
  if (end === overlap + 1) return insertMissingOrderedEntries(state, canonical)

  const next = canonical.findLastIndex(message => local.has(message.id)) + 1
  if (canonical[next]?.role !== 'user') return insertMissingOrderedEntries(state, canonical)
  return insertMissingOrderedEntries(state, [
    ...canonical.slice(0, next),
    ...state.slice(overlap + 1, end),
    ...canonical.slice(next),
  ])
}

export interface StreamIdentity {
  taskId?: string
  threadId?: string
  subtaskId: string
  clientUserMessageId?: string
  itemId?: string
  parentToolUseId?: string
}

function streamAssistantTarget(state: ChatMessage[], identity: StreamIdentity) {
  const positionsForState = streamPositions(state)
  const turn = positionsForState.turns.get(identity.subtaskId)
  const assistants = turn?.assistants
  const boundary = turn?.lastUser ?? -1
  const latest = assistants?.at(-1) ?? -1
  const current = latest > boundary ? latest : -1
  const owners =
    identity.itemId && turn && (turn.assistants.length > 1 || latest < boundary)
      ? earlierItems(state, turn, current)
      : undefined
  // A new child may arrive after guidance has split its parent's turn.
  const owner =
    owners?.first(identity.itemId!) ??
    (identity.parentToolUseId ? owners?.first(identity.parentToolUseId) : undefined)
  return { index: owner ?? current, earlier: owner !== undefined, boundary, assistants }
}

function blockAt(
  blocks: ChatProcessingBlock[],
  position: NonNullable<ReturnType<typeof blockPosition>>
): ChatProcessingBlock | ProcessingBlock | undefined {
  if (!position.parent) return blocks[position.index]
  const parent = blockAt(blocks, position.parent)
  return parent?.type === 'subagent' ? parent.children?.[position.index] : undefined
}

export function nativeSubagentTarget(
  state: ChatMessage[],
  subtaskId: string,
  itemId: string,
  parentToolUseId?: string
) {
  const { index } = streamAssistantTarget(state, { subtaskId, itemId, parentToolUseId })
  return nativeSubagentBlock(state[index], itemId, parentToolUseId)
}

export function nativeSubagentStatus(data: Record<string, unknown>) {
  const id = idField(data, 'blockId') ?? idField(data, 'block_id')
  if (!id?.startsWith('subagent-')) return
  const updates = recordField(data, 'updates')
  const status = updates.agentStatus ?? updates.agent_status
  if (status == null) return
  const terminal =
    data.block == null &&
    data.replacesItemId == null &&
    data.replaces_item_id == null &&
    updates.parentToolUseId == null &&
    updates.parent_tool_use_id == null &&
    ((status === 'done' && updates.status === 'done') ||
      (status === 'interrupted' && updates.status === 'error'))
  return { id, thread: id.slice('subagent-'.length), terminal }
}

// A wait reports its own turn, but the executor addresses the original
// spawn by native thread ID. Never bind the wait's user to the spawn.
export function nativeSubagentStatusTarget(
  state: ChatMessage[],
  identity: StreamIdentity,
  data: Record<string, unknown>
): StreamIdentity | undefined {
  const notification = nativeSubagentStatus(data)
  if (!notification) return identity
  const { id, thread, terminal } = notification
  const { index } = streamAssistantTarget(state, { subtaskId: identity.subtaskId, itemId: id })
  const source = state[index]
  if (
    !thread.trim() ||
    !source ||
    source.runtimeStatus === 'cancelled' ||
    (source.sessionOffset ?? 0) !== 0 ||
    (source.taskId && identity.taskId && source.taskId !== identity.taskId) ||
    (source.threadId && identity.threadId && source.threadId !== identity.threadId)
  )
    return
  if (source.blocks && blockPosition(source.blocks, id)) {
    const block = nativeSubagentBlock(source, id)?.block
    return block?.type === 'subagent' &&
      block.agentThreadId === thread &&
      isActiveStatus(block.status)
      ? identity
      : undefined
  }
  if (!terminal || !identity.taskId || source.taskId !== identity.taskId) return
  const agent = mobileSubagentSummary(state).owners.latest(thread)
  if (!agent || agent.id !== id || agent.agentThreadId !== thread || !isActiveStatus(agent.status))
    return
  const target = { subtaskId: agent.subtaskId, itemId: id }
  const ownerIndex = streamAssistantTarget(state, target).index
  const owner = state[ownerIndex]
  if (!owner || ownerIndex >= index || !sameNativeSession(source, owner)) return
  const block = nativeSubagentBlock(owner, id)?.block
  if (
    block?.type === 'subagent' &&
    sameNativeSubagent(block, agent) &&
    isActiveStatus(block.status)
  )
    return target
}

export function nativeSubagentBlock(
  row: ChatMessage | undefined,
  itemId: string,
  parentToolUseId?: string
) {
  if (!row?.blocks || row.runtimeStatus === 'cancelled') return
  const position = blockPosition(row.blocks, itemId)
  const block = position && blockAt(row.blocks, position)
  // A supplied parent may establish a new child, never reparent an existing ID.
  const parentId = block ? block.parentToolUseId : parentToolUseId
  const parent = position?.parent ?? (parentId && blockPosition(row.blocks, parentId))
  const agent = parent ? blockAt(row.blocks, parent) : block
  if (agent?.type !== 'subagent' || !agent.agentThreadId) return
  if (parentToolUseId && agent.id !== parentToolUseId) return
  return { agent, block }
}

// Without prior deltas a child's first event can be its final snapshot.
// Once the agent finishes, accept only terminal results and never reopen a child.
export function acceptsNativeBlockEvent(
  { agent, block }: NonNullable<ReturnType<typeof nativeSubagentBlock>>,
  status: ChatBlockStatus | undefined,
  created = false
) {
  if (block && (created || isTerminalBlockStatus(block.status))) return false
  return isActiveStatus(agent.status) || (!!status && isTerminalBlockStatus(status))
}

export function acceptsChildCreation(
  row: ChatMessage,
  incoming: ChatProcessingBlock,
  replacesItemId?: string
) {
  if (incoming.type !== 'tool' && incoming.type !== 'text' && incoming.type !== 'thinking')
    return true
  const parent = incoming.parentToolUseId
  const existing = row.blocks && blockPosition(row.blocks, incoming.id)
  const target = nativeSubagentBlock(row, incoming.id, existing ? undefined : parent)
  if (target) return !replacesItemId && acceptsNativeBlockEvent(target, incoming.status, true)
  if (parent && row.runtimeStatus === 'cancelled') return false
  if (!existing || !row.blocks) return true
  // Keep the first child and its deltas while its parent is still loading.
  // A loaded ordinary tool can own a block on the main timeline.
  const previous = blockAt(row.blocks, existing)
  return previous?.parentToolUseId === parent && (!parent || !!blockPosition(row.blocks, parent))
}

export function updateStreamAssistant(
  state: ChatMessage[],
  identity: StreamIdentity,
  update: (message: ChatMessage) => ChatMessage
): ChatMessage[] {
  const { index, earlier, boundary, assistants } = streamAssistantTarget(state, identity)
  if (index < 0) {
    const afterUser = (assistants?.[0] ?? Infinity) < boundary
    const message = update({
      id: mobileAssistantViewId(identity.subtaskId, afterUser ? state[boundary] : undefined),
      taskId: identity.taskId,
      ...(identity.threadId && { threadId: identity.threadId }),
      subtaskId: identity.subtaskId,
      runtimeClientUserMessageId: identity.clientUserMessageId,
      role: 'assistant',
      content: '',
      status: 'pending',
      createdAt: Date.now(),
    })
    const position = boundary < 0 ? state.length : boundary + 1
    const next = state.slice()
    next.splice(position, 0, message)
    return applyActivityDelta(state, next, activeMessage(message))
  }

  const previous = state[index]!
  const client = previous.runtimeClientUserMessageId ?? identity.clientUserMessageId
  const message = update({
    ...previous,
    taskId: identity.taskId ?? previous.taskId,
    ...(!previous.threadId && identity.threadId && { threadId: identity.threadId }),
    runtimeClientUserMessageId: client,
  })
  const next = replaceAssistant(state, index, message, earlier)
  if (client && client !== previous.runtimeClientUserMessageId) {
    const users = userMessageIndices.get(state)
    if (users) userMessageIndices.set(next, users.withReply(client, index))
  }
  return next
}

function replaceAssistant(
  state: ChatMessage[],
  index: number,
  message: ChatMessage,
  earlier: boolean
) {
  const previous = state[index]!
  const positionsForState = streamPositions(state)
  const turn = earlier ? positionsForState.turns.get(message.subtaskId!) : undefined
  const next = replaceStreamRow(state, index, message)
  // Deltas to an existing block cannot change which IDs this row owns.
  const updated =
    turn?.earlierItems &&
    (!sameDisplayOrder(previous.runtimeDisplayItems, message.runtimeDisplayItems) ||
      previous.blocks?.length !== message.blocks?.length)
      ? updateOwners(turn.earlierItems, index, previous, message)
      : undefined
  positions.set(
    next,
    updated && turn
      ? {
          ...positionsForState,
          turns: positionsForState.turns.with(
            message.subtaskId!,
            { ...turn, earlierItems: updated },
            true
          ),
        }
      : positionsForState
  )
  retainSubagentRows(state, next, index)
  return applyActivityDelta(state, next, activeMessage(message) - activeMessage(previous))
}

// A null value marks a withdrawal. Only later evidence for this exact item
// can restore it. A snapshot can be ahead of the last observed partial text.
export type RetryItems = Map<string, { content: string; complete?: boolean } | null>

export function withdrawOutput(ids: string[], pending: RetryItems = new Map()) {
  for (const id of ids) pending.set(id, null)
  return pending
}

function reconcileRetryRow(row: ChatMessage, pending: RetryItems) {
  let changed = false
  let proseChanged = false
  function reconcile<T extends { id: string; type: string }>(source?: T[]) {
    if (!source) return
    const result: T[] = []
    for (const item of source) {
      const replacement = pending.get(item.id)
      if (replacement === null) {
        changed = true
        if (item.type === 'assistant_text') proseChanged = true
        continue
      }
      if (
        !replacement ||
        (item.type !== 'assistant_text' && item.type !== 'text') ||
        !('content' in item) ||
        typeof item.content !== 'string'
      ) {
        result.push(item)
        continue
      }
      // Match the history projection once per assembled reply, after offsets and fences settle.
      const content =
        item.type === 'assistant_text'
          ? stripCodexUiDirectives(replacement.content)
          : replacement.content
      if (
        item.content === content ||
        (!replacement.complete && (hasTextGap(replacement) || item.content.startsWith(content)))
      ) {
        result.push(item)
        continue
      }
      changed = true
      if (item.type === 'assistant_text') proseChanged = true
      result.push({ ...item, content, contentOriginalChars: undefined })
    }
    return result
  }
  const items = reconcile(row.runtimeDisplayItems)
  const blocks = reconcile(row.blocks)
  if (!changed) return row
  const content = items && proseChanged ? withDisplayItems(items).content : row.content
  // Match the shared projection: a completed, empty segment before guidance
  // has no row. Keep the live placeholder and any independently visible result.
  if (
    row.status === 'completed' &&
    row.runtimeStatus !== 'cancelled' &&
    !content &&
    !items?.length &&
    !blocks?.length &&
    !row.stoppedNotice &&
    !row.fileChanges &&
    !row.error &&
    !row.attachments?.length &&
    !row.streamingThinkingContent
  )
    return null
  return { ...row, content, runtimeDisplayItems: items, blocks }
}

export function streamOutputChunk(name: string, payload: Record<string, unknown>) {
  let chunk: ChatChunkPayload | undefined
  emitResponseApiEvent(
    {
      onChatChunk(value) {
        chunk = value
      },
    },
    name,
    payload,
    createResponseApiStreamState()
  )
  return chunk
}

// A retry withdraws unfinished text, including text reclassified as a process
// block. Never create an assistant or bind a new user for a removal.
export function reconcileRetryOutput(state: ChatMessage[], subtaskId: string, pending: RetryItems) {
  const turn = streamPositions(state).turns.get(subtaskId)
  if (!turn?.assistants.length) return state
  const last = turn.assistants.at(-1)!
  const current = last > (turn.lastUser ?? -1) ? last : -1
  const affected = new Set<number>()
  if (current >= 0) affected.add(current)
  if (turn.assistants[0] !== current) {
    const owners = earlierItems(state, turn, current)
    for (const id of pending.keys()) for (const index of owners.indices(id)) affected.add(index)
  }
  let next = state
  const removed = new Set<number>()
  for (const index of affected) {
    const row = next[index]!
    const updated = reconcileRetryRow(row, pending)
    if (!updated) removed.add(index)
    else if (updated !== row) next = replaceAssistant(next, index, updated, index !== current)
  }
  if (removed.size) next = removeCompletedRows(next, removed)
  if (next !== state) retainPendingMobileUserInput(state, next)
  return next
}
