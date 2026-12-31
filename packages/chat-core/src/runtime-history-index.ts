import { compareNativePositions } from './runtime-conversation'
import { appendHistory, historyPrefix, lastHistoryIndex } from './runtime-history-pages'
import { retainProjectionForRemoval } from './runtime-turn-projection'
import { isUnsettledTurnStatus, isUserDeliveryOnly } from './runtime-turn-merge'
import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'
import type {
  RuntimeConversationItem as Item,
  RuntimeConversationTurn as Turn,
  ToolBlock,
} from './runtime-conversation'

interface Aliases {
  users: string[]
  userSet: ReadonlySet<string>
  assistants: string[]
}

export interface RuntimeGuidanceIdIndex {
  readonly size: number
  has(id: string): boolean
}

interface ActiveSleepEntry {
  order: number
  block: ToolBlock
}

interface ActiveSleepIndex {
  byId: BTree<string, ActiveSleepEntry>
  byOrder: BTree<number, ToolBlock>
  nextOrder: number
}

const identities = new WeakMap<Turn, Aliases>()
const EMPTY_GUIDANCE_TREE = EmptyBTree as BTree<string, number>
const guidanceIdentities = new WeakMap<Turn, BTree<string, number>>()
const EMPTY_SLEEP_BY_ID = EmptyBTree as BTree<string, ActiveSleepEntry>
const EMPTY_SLEEP_BY_ORDER = EmptyBTree as BTree<number, ToolBlock>
const EMPTY_SLEEP_INDEX: ActiveSleepIndex = {
  byId: EMPTY_SLEEP_BY_ID,
  byOrder: EMPTY_SLEEP_BY_ORDER,
  nextOrder: 0,
}
const activeSleepBlocks = new WeakMap<readonly Item[], ActiveSleepIndex>()

function guidanceItemId(item: Item | undefined): string | undefined {
  return item?.type === 'user_message' && item.message.runtimeGuidance === true
    ? item.message.id || item.id || undefined
    : undefined
}

function activeSleepEntry(item: Item | undefined): [string, ToolBlock] | undefined {
  if (item?.type !== 'block') return undefined
  const block = item.block
  if (
    block.type !== 'tool' ||
    block.parentToolUseId ||
    block.toolName !== 'sleep' ||
    block.status === 'done' ||
    block.status === 'error'
  ) {
    return undefined
  }
  const id = block.id || item.id
  return id ? [id, block] : undefined
}

// Interaction IDs are turn-scoped and child agents can resume across turns.
function hasAssistantAlias(item: Item) {
  return (
    item.type === 'assistant_text' ||
    (item.type === 'block' &&
      item.block.type !== 'subagent' &&
      !(item.block.type === 'tool' && item.block.toolName === 'request_user_input'))
  )
}

// Native item IDs only identify aliases inside their session. All frozen
// segments share an offset, so use their durable turn identity as well.
function assistantScope(turn: Turn) {
  const offset = turn.sessionOffset ?? 0
  return offset < 0 && turn.id != null
    ? `f:${offset}:${turn.id.length}:${turn.id}:`
    : `a:${offset}:`
}

function sameAssistantScope(before: Turn, after: Turn) {
  const offset = before.sessionOffset ?? 0
  return offset === (after.sessionOffset ?? 0) && (offset >= 0 || before.id === after.id)
}

function aliases(turn: Turn): Aliases {
  const cached = identities.get(turn)
  if (cached) return cached
  const users = new Set<string>()
  const assistants: string[] = []
  const scope = assistantScope(turn)
  if (turn.clientUserMessageId) users.add(turn.clientUserMessageId)
  for (const item of turn.items) {
    if (item.type === 'user_message') {
      users.add(item.id)
      users.add(item.message.id)
    } else if (hasAssistantAlias(item)) {
      assistants.push(scope + item.id)
    }
  }
  const ids = { users: Array.from(users), userSet: users, assistants }
  identities.set(turn, ids)
  return ids
}

export function haveConflictingUserMessageIds(left: Turn, right: Turn): boolean {
  const leftAliases = aliases(left)
  const rightAliases = aliases(right)
  if (!leftAliases.users.length || !rightAliases.users.length) return false
  const [smaller, larger] =
    leftAliases.users.length <= rightAliases.users.length
      ? [leftAliases.users, rightAliases.userSet]
      : [rightAliases.users, leftAliases.userSet]
  for (const id of smaller) {
    if (larger.has(id)) return false
  }
  return true
}

export function runtimeConversationTurnClientUserMessageIds(turn: Turn) {
  return aliases(turn).users
}

export function runtimeConversationTurnAssistantKeys(turn: Turn) {
  return aliases(turn).assistants
}

export function runtimeConversationTurnGuidanceIds(
  turn: Turn | undefined
): RuntimeGuidanceIdIndex {
  if (!turn?.items.length) return EMPTY_GUIDANCE_TREE
  const cached = guidanceIdentities.get(turn)
  if (cached) return cached
  let ids: BTree<string, number> | null = null
  for (const item of turn.items) {
    const id = guidanceItemId(item)
    if (!id) continue
    ids ??= EMPTY_GUIDANCE_TREE.clone()
    ids.set(id, (ids.get(id) ?? 0) + 1)
  }
  const result = ids ?? EMPTY_GUIDANCE_TREE
  guidanceIdentities.set(turn, result)
  return result
}

export function runtimeConversationTurnActiveSleep(turn: Turn | undefined): ToolBlock | undefined {
  if (!turn?.items.length) return undefined
  let active = activeSleepBlocks.get(turn.items)
  if (!active) {
    let byId: BTree<string, ActiveSleepEntry> | null = null
    let byOrder: BTree<number, ToolBlock> | null = null
    let nextOrder = 0
    for (const item of turn.items) {
      const entry = activeSleepEntry(item)
      if (!entry) continue
      byId ??= EMPTY_SLEEP_BY_ID.clone()
      byOrder ??= EMPTY_SLEEP_BY_ORDER.clone()
      const existing = byId.get(entry[0])
      if (existing) byOrder.delete(existing.order)
      const order = nextOrder++
      byId.set(entry[0], { order, block: entry[1] })
      byOrder.set(order, entry[1])
    }
    active = byId && byOrder ? { byId, byOrder, nextOrder } : EMPTY_SLEEP_INDEX
    activeSleepBlocks.set(turn.items, active)
  }
  const latestOrder = active.byOrder.maxKey()
  return latestOrder === undefined ? undefined : active.byOrder.get(latestOrder)
}

function retainTurnAliases(before: Turn, after: Turn) {
  const ids = identities.get(before)
  if (ids) identities.set(after, ids)
}

export function isEvictableProcessingBlock(item?: Item): boolean {
  return (
    item?.type === 'block' &&
    item.position === undefined &&
    (item.block.type !== 'text' || Boolean(item.block.parentToolUseId))
  )
}

// An action may insert, reclassify and trim items in the same turn. Only the
// final count difference belongs in the persistent index. Keep the ordered
// alias arrays lazy until a full reconciliation actually needs them.
export class TurnAliasChanges {
  processingDelta = 0
  // A deletion or newly eligible block can shorten the retained prefix.
  processingStart = Infinity
  private deltas?: Map<string, number>
  private userChanged = false
  private scope?: string
  private guidanceDeltas?: Map<string, number>
  private sleepUpdates?: Map<string, ToolBlock | null>

  private readonly source: Turn

  constructor(turn: Turn) {
    this.source = turn
  }

  get unchanged() {
    // A zero net count can still reorder IDs. Only share an untouched list.
    return !this.userChanged && !this.deltas
  }

  get userAliasesChanged() {
    return this.userChanged
  }

  private change(id: string, amount: number) {
    const deltas = (this.deltas ??= new Map<string, number>())
    const delta = (deltas.get(id) ?? 0) + amount
    if (delta) deltas.set(id, delta)
    else deltas.delete(id)
  }

  private changeGuidance(id: string, amount: number) {
    const deltas = (this.guidanceDeltas ??= new Map<string, number>())
    const delta = (deltas.get(id) ?? 0) + amount
    if (delta) deltas.set(id, delta)
    else deltas.delete(id)
  }

  record(before: Item | undefined, after?: Item, index = 0) {
    const delta = Number(isEvictableProcessingBlock(after)) - Number(isEvictableProcessingBlock(before))
    this.processingDelta += delta
    if (!after || delta > 0) this.processingStart = Math.min(this.processingStart, index)
    if (before?.type === 'user_message' || after?.type === 'user_message') this.userChanged = true
    const removedGuidance = guidanceItemId(before)
    const addedGuidance = guidanceItemId(after)
    if (removedGuidance !== addedGuidance) {
      if (removedGuidance !== undefined) this.changeGuidance(removedGuidance, -1)
      if (addedGuidance !== undefined) this.changeGuidance(addedGuidance, 1)
    }
    const removedSleep = activeSleepEntry(before)
    const addedSleep = activeSleepEntry(after)
    if (removedSleep?.[0] !== addedSleep?.[0] || removedSleep?.[1] !== addedSleep?.[1]) {
      const updates = (this.sleepUpdates ??= new Map<string, ToolBlock | null>())
      if (removedSleep && removedSleep[0] !== addedSleep?.[0]) {
        updates.set(removedSleep[0], null)
      }
      if (addedSleep) {
        updates.set(addedSleep[0], addedSleep[1])
      }
    }
    const removed = before && hasAssistantAlias(before) ? before.id : undefined
    const added = after && hasAssistantAlias(after) ? after.id : undefined
    if (removed === added) return
    this.scope ??= assistantScope(this.source)
    if (removed !== undefined) this.change(this.scope + removed, -1)
    if (added !== undefined) this.change(this.scope + added, 1)
  }

  propagateGuidance(before: Turn, after: Turn) {
    const cached = guidanceIdentities.get(before)
    if (!cached) return
    if (!this.guidanceDeltas?.size) {
      guidanceIdentities.set(after, cached)
      return
    }
    const next = cached.clone()
    for (const [id, delta] of this.guidanceDeltas) {
      const count = (next.get(id) ?? 0) + delta
      if (count > 0) next.set(id, count)
      else next.delete(id)
    }
    guidanceIdentities.set(after, next.size ? next : EMPTY_GUIDANCE_TREE)
  }

  propagateSleep(before: Turn, after: Turn) {
    if (after.status !== 'streaming') return
    const cached = activeSleepBlocks.get(before.items)
    if (!cached) return
    if (!this.sleepUpdates?.size) {
      activeSleepBlocks.set(after.items, cached)
      return
    }
    const byId = cached.byId.clone()
    const byOrder = cached.byOrder.clone()
    let nextOrder = cached.nextOrder
    for (const [id, block] of this.sleepUpdates) {
      const existing = byId.get(id)
      if (block) {
        const order = existing ? existing.order : nextOrder++
        byId.set(id, { order, block })
        byOrder.set(order, block)
      } else if (existing) {
        byId.delete(id)
        byOrder.delete(existing.order)
      }
    }
    activeSleepBlocks.set(
      after.items,
      byOrder.size ? { byId, byOrder, nextOrder } : EMPTY_SLEEP_INDEX
    )
  }

  private compare(before: string[], after: string[]) {
    if (before === after) return
    const length = Math.max(before.length, after.length)
    for (let i = 0; i < length; i++) {
      if (before[i] === after[i]) continue
      if (i < before.length) this.change(before[i], -1)
      if (i < after.length) this.change(after[i], 1)
    }
  }

  static between(before: Turn, after: Turn, edits?: TurnAliasChanges) {
    // User aliases are deduplicated across the client ID and user messages.
    // Only whole snapshots and user edits need to compare the materialized IDs.
    if (
      edits && !edits.userChanged &&
      before.clientUserMessageId === after.clientUserMessageId &&
      sameAssistantScope(edits.source, after)
    ) return edits.deltas
    const a = aliases(before)
    const b = aliases(after)
    const changes = new TurnAliasChanges(after)
    changes.compare(a.users, b.users)
    changes.compare(a.assistants, b.assistants)
    return changes.deltas
  }
}

// Build the base once during full hydration. Changed entries live in a
// copy-on-write tree, so branching an older snapshot never copies its base.
export class SnapshotMap<T> {
  private readonly base: Map<string, T>
  private readonly changes?: BTree<string, T | null>

  constructor(base = new Map<string, T>(), changes?: BTree<string, T | null>) {
    this.base = base
    this.changes = changes
  }

  fork() {
    return new SnapshotMap<T>(this.base, this.changes?.clone() ?? EmptyBTree.clone())
  }

  get(key: string) {
    const change = this.changes?.get(key)
    return change === null ? undefined : change ?? this.base.get(key)
  }

  set(key: string, value?: T) {
    if (!this.changes) {
      if (value === undefined) this.base.delete(key)
      else this.base.set(key, value)
    } else if (this.base.get(key) === value) this.changes.delete(key)
    else this.changes.set(key, value ?? null)
  }
}

class Counts {
  private readonly counts: SnapshotMap<number>

  constructor(counts = new SnapshotMap<number>()) {
    this.counts = counts
  }

  fork() {
    return new Counts(this.counts.fork())
  }

  count(id: string) {
    return this.counts.get(id) ?? 0
  }

  private change(id: string, delta: number) {
    const count = this.count(id) + delta
    this.counts.set(id, count || undefined)
  }

  addTurn(turn: Turn, delta = 1) {
    const ids = aliases(turn)
    if (turn.id) this.change(turn.id, delta)
    for (const id of ids.users) this.change(id, delta)
    for (const id of ids.assistants) this.change(id, delta)
  }

  apply(deltas: ReadonlyMap<string, number>) {
    for (const [id, delta] of deltas) this.change(id, delta)
  }
}

// Only the first turn can overlap an older page without a full reconciliation.
const tails = new WeakMap<Turn[], Counts>()
// Turn and user IDs have distinct namespaces. Store positions relative to the
// original page so prepending a page only moves the origin. A shared alias
// still needs the original first-match rules until the next reconciliation.
class TurnLocations {
  private readonly entries: SnapshotMap<number | 'shared'>
  private readonly offset: number
  pending: number
  unsettled: number

  constructor(entries = new SnapshotMap<number | 'shared'>(), offset = 0, pending = 0, unsettled = 0) {
    this.entries = entries
    this.offset = offset
    this.pending = pending
    this.unsettled = unsettled
  }

  fork(shift = 0) {
    return new TurnLocations(this.entries.fork(), this.offset + shift, this.pending, this.unsettled)
  }

  find(key: string) {
    const position = this.entries.get(key)
    if (position === 'shared') return undefined
    return position === undefined ? -1 : position + this.offset
  }

  private update(key: string, index?: number) {
    const current = this.entries.get(key)
    if (current === 'shared') return
    if (index === undefined) this.entries.set(key, undefined)
    else this.entries.set(key, current === undefined ? index - this.offset : 'shared')
  }

  updateTurn(turn: Turn, index?: number) {
    if (isUnsettledTurnStatus(turn.status)) this.unsettled += index === undefined ? -1 : 1
    if (turn.id) this.update('t:' + turn.id, index)
    else this.pending += index === undefined ? -1 : 1
    for (const id of aliases(turn).users) this.update('u:' + id, index)
  }
}

const locations = new WeakMap<Turn[], TurnLocations>()

export function latestUnsettledHistoryTurn(turns: Turn[]) {
  if (locations.get(turns)?.unsettled === 0) return undefined
  const index = lastHistoryIndex(turns, turn => !!turn && isUnsettledTurnStatus(turn.status))
  return index < 0 ? undefined : turns[index]
}

export function hasUnsettledHistory(turns: Turn[]) {
  if (turns.length < 2) return turns.length === 1 && isUnsettledTurnStatus(turns[0].status)
  indexRuntimeHistorySnapshot(turns)
  return locations.get(turns)!.unsettled > 0
}

export function hasBoundHistory(turns: Turn[]) {
  return locations.get(turns)?.pending === 0
}

export function findHistoryTurn(
  turns: Turn[],
  id: string | undefined,
  match: 'first' | 'last' = 'first'
): number {
  if (id === undefined) return -1
  const index = locations.get(turns)?.find('t:' + id)
  if (index !== undefined) return index
  return match === 'last'
    ? lastHistoryIndex(turns, turn => turn.id === id)
    : turns.findIndex(turn => turn.id === id)
}

export function findClientUserTurn(turns: Turn[], id: string): number {
  const index = locations.get(turns)?.find('u:' + id)
  if (index !== undefined) return index
  return turns.findIndex(turn => {
    if (turn.clientUserMessageId === id) return true
    return identities.get(turn)?.userSet.has(id) ?? hasRuntimeConversationUserIdentity(turn, id)
  })
}

export function hasHistoryUserMessage(turns: Turn[], id: string): boolean {
  const index = locations.get(turns)?.find('u:' + id)
  if (index !== undefined) return index >= 0 && hasRuntimeConversationUserIdentity(turns[index], id)
  return turns.some(turn => hasRuntimeConversationUserIdentity(turn, id))
}

export function hasStartedTurnForMessage(turns: Turn[], id: string): boolean {
  const started = (turn: Turn) =>
    turn.id !== null &&
    !turn.orderOnly &&
    turn.status !== 'pending' &&
    (turn.clientUserMessageId === id ||
      turn.items.some(
        item => item.type === 'user_message' && item.id === id && !item.message.runtimeGuidance
      )) &&
    !isUserDeliveryOnly(turn)
  // A shared alias may refer to a pending turn and a later accepted turn.
  const index = locations.get(turns)?.find('u:' + id)
  return index === undefined ? turns.some(started) : index >= 0 && started(turns[index])
}

export function hasRuntimeConversationUserIdentity(turn: Turn, id: string): boolean {
  return turn.items.some(
    item => item.type === 'user_message' && (item.id === id || item.message.id === id)
  )
}

function positioned(turn: Turn): turn is Turn & { position: number; id: string } {
  return Boolean(turn.id) && Number.isSafeInteger(turn.position)
}

function extendTail(turns: Turn[], suffix?: Counts) {
  let previous = turns[0]
  if (!positioned(previous) || !positioned(turns[turns.length - 1])) return
  const ids = suffix?.fork() ?? new Counts()
  for (let index = 1; index < turns.length; index++) {
    const turn = turns[index]
    if (!positioned(turn) || compareNativePositions(turn, previous) <= 0 || ids.count(turn.id)) return
    previous = turn
    ids.addTurn(turn)
  }
  return ids
}

// A refresh can replace just a few turns. Reuse all unchanged identities
// while checking that the original native order still describes the result.
function refreshTail(before: Turn[], after: Turn[]) {
  const ids = tails.get(before)
  if (!ids || before.length !== after.length) return
  let next = ids
  const reordered = before.some((old, index) => {
    const turn = after[index]
    if (old === turn) return false
    if (turn.id !== old.id || compareNativePositions(turn, old) !== 0) return true
    const deltas = index ? TurnAliasChanges.between(old, turn) : undefined
    if (deltas?.size) {
      if (next === ids) next = ids.fork()
      next.apply(deltas)
    }
    return false
  })
  if (!reordered) return next
}

export function indexRuntimeHistorySnapshot(turns: Turn[], before?: Turn[]) {
  if (turns.length < 2 || locations.has(turns)) return
  const index = new TurnLocations()
  turns.forEach((turn, i) => index.updateTurn(turn, i))
  locations.set(turns, index)
  const ids = (before && refreshTail(before, turns)) ?? extendTail(turns)
  if (ids) tails.set(turns, ids)
}

export function retainHistoryForAppend(before: Turn[], after: Turn[], turn: Turn) {
  const next = locations.get(before)?.fork()
  if (!next) return indexRuntimeHistorySnapshot(after)
  next.updateTurn(turn, before.length)
  locations.set(after, next)
}

// A failed launch is normally the last turn or immediately before its retry.
// Share older pages and update just the positions shifted by its removal.
export function removeHistoryTurn(before: Turn[], id: string): Turn[] {
  const index = locations.get(before)
  const removed = index?.find('t:' + id)
  if (removed === undefined || !index) {
    const after = before.filter(turn => turn.id !== id)
    indexRuntimeHistorySnapshot(after)
    return after
  }
  if (removed < 0) return before
  const after = appendHistory(historyPrefix(before, removed), before.slice(removed + 1))
  const next = index.fork()
  next.updateTurn(before[removed])
  for (let i = removed; i < after.length; i++) {
    next.updateTurn(after[i])
    next.updateTurn(after[i], i)
  }
  locations.set(after, next)
  const tail = tails.get(before)
  if (tail && after.length > 1) {
    const remaining = tail.fork()
    // The first row is outside the tail. Removing it promotes the second.
    remaining.addTurn(before[Math.max(1, removed)], -1)
    tails.set(after, remaining)
  }
  retainProjectionForRemoval(before, after, removed)
  return after
}

export function retainHistoryForMerge(before: Turn[], after: Turn[], target: number, removed: number) {
  const next = locations.get(before)?.fork()
  if (!next) return indexRuntimeHistorySnapshot(after)
  // Only positions after the removed row shift. Clear both old aliases
  // before inserting the merged turn, which can own either identity.
  next.updateTurn(before[target])
  next.updateTurn(before[removed])
  next.updateTurn(after[target], target)
  for (let i = removed; i < after.length; i++) {
    next.updateTurn(after[i])
    next.updateTurn(after[i], i)
  }
  locations.set(after, next)
}

export function independentHistoryTail(local: Turn[], snapshot: Turn[]) {
  const ids = tails.get(local)
  if (!ids) return
  const first = local[0]
  if (!positioned(first) || ids.count(first.id)) return
  for (const turn of snapshot) {
    if (!positioned(turn)) return
    const order = compareNativePositions(turn, first)
    if (
      order > 0 ||
      (order === 0 && turn.id !== first.id) ||
      ids.count(turn.id) ||
      aliases(turn).users.some(id => ids.count(id)) ||
      aliases(turn).assistants.some(id => ids.count(id))
    )
      return
  }
  return ids
}

export function retainHistoryForPrepend(before: Turn[], next: Turn[], prefix: Turn[], suffix: Counts) {
  const index = locations.get(before)!.fork(prefix.length - 1)
  index.updateTurn(before[0])
  prefix.forEach((turn, i) => index.updateTurn(turn, i))
  locations.set(next, index)
  const ids = prefix.length === 1 ? suffix : extendTail(prefix, suffix)
  if (ids) tails.set(next, ids)
}

export function retainHistoryForReplacement(
  before: Turn[],
  after: Turn[],
  index: number,
  edits?: TurnAliasChanges
) {
  const old = before[index]
  const turn = after[index]
  // The first turn and unpositioned histories still cache aliases for hydration.
  const unchanged =
    old.clientUserMessageId === turn.clientUserMessageId &&
    sameAssistantScope(old, turn) &&
    (old.items === turn.items || edits?.unchanged)
  if (unchanged) retainTurnAliases(old, turn)
  if (old.items === turn.items) {
    const cached = guidanceIdentities.get(old)
    if (cached) guidanceIdentities.set(turn, cached)
  } else if (edits) {
    edits.propagateGuidance(old, turn)
    edits.propagateSleep(old, turn)
  }
  const previous = locations.get(before)
  if (previous) {
    const unchangedIds =
      old.id === turn.id && old.clientUserMessageId === turn.clientUserMessageId &&
      (old.items === turn.items || edits?.userAliasesChanged === false)
    if (unchangedIds) {
      const delta = Number(isUnsettledTurnStatus(turn.status)) - Number(isUnsettledTurnStatus(old.status))
      const next = delta ? previous.fork() : previous
      if (delta) next.unsettled += delta
      locations.set(after, next)
    } else {
      const next = previous.fork()
      next.updateTurn(old)
      next.updateTurn(turn, index)
      locations.set(after, next)
    }
  }
  const ids = tails.get(before)
  if (!ids || compareNativePositions(turn, old) !== 0 || turn.id !== old.id) return
  const deltas = index && !unchanged ? TurnAliasChanges.between(old, turn, edits) : undefined
  if (!deltas?.size) {
    tails.set(after, ids)
    return
  }
  const next = ids.fork()
  next.apply(deltas)
  tails.set(after, next)
}
