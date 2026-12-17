import { compareNativePositions } from './runtime-conversation'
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

function aliases(turn: Turn): Aliases {
  const cached = identities.get(turn)
  if (cached) return cached
  const users = new Set<string>()
  const assistants: string[] = []
  if (turn.clientUserMessageId) users.add(turn.clientUserMessageId)
  for (const item of turn.items) {
    if (item.type === 'user_message') {
      users.add(item.id)
      users.add(item.message.id)
    } else if (hasAssistantAlias(item)) {
      assistants.push(item.id)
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

export function runtimeConversationTurnAssistantItemIds(turn: Turn) {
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

// An action may insert, reclassify and trim items in the same turn. Only the
// final count difference belongs in the persistent index. Keep the ordered
// alias arrays lazy until a full reconciliation actually needs them.
export class TurnAliasChanges {
  private deltas?: Map<string, number>
  private userChanged = false
  private guidanceDeltas?: Map<string, number>
  private sleepUpdates?: Map<string, ToolBlock | null>

  get unchanged() {
    // A zero net count can still reorder IDs. Only share an untouched list.
    return !this.userChanged && !this.deltas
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

  record(before: Item | undefined, after?: Item) {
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
    if (removed !== undefined) this.change(removed, -1)
    if (added !== undefined) this.change(added, 1)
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
    if (edits && !edits.userChanged && before.clientUserMessageId === after.clientUserMessageId)
      return edits.deltas
    const a = aliases(before)
    const b = aliases(after)
    const changes = new TurnAliasChanges()
    changes.compare(a.users, b.users)
    changes.compare(a.assistants, b.assistants)
    return changes.deltas
  }
}

// Build the base once during full hydration. Changed counts live in a
// copy-on-write tree, so branching an older snapshot never copies its base.
class Counts {
  private readonly base: Map<string, number>
  private readonly changes?: BTree<string, number>

  constructor(base = new Map<string, number>(), changes?: BTree<string, number>) {
    this.base = base
    this.changes = changes
  }

  fork() {
    return new Counts(this.base, this.changes?.clone() ?? EmptyBTree.clone())
  }

  count(id: string) {
    return this.changes?.get(id) ?? this.base.get(id) ?? 0
  }

  private change(id: string, delta: number) {
    const count = this.count(id) + delta
    if (!this.changes) this.base.set(id, count)
    else if ((this.base.get(id) ?? 0) === count) this.changes.delete(id)
    else this.changes.set(id, count)
  }

  addTurn(turn: Turn) {
    const ids = aliases(turn)
    if (turn.id) this.change(turn.id, 1)
    for (const id of ids.users) this.change(id, 1)
    for (const id of ids.assistants) this.change(id, 1)
  }

  apply(deltas: ReadonlyMap<string, number>) {
    for (const [id, delta] of deltas) this.change(id, delta)
  }
}

// Only the first turn can overlap an older page without a full reconciliation.
const tails = new WeakMap<Turn[], Counts>()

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
  if (turns.length < 2 || tails.has(turns)) return
  const ids = (before && refreshTail(before, turns)) ?? extendTail(turns)
  if (ids) tails.set(turns, ids)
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

export function retainHistoryForPrepend(next: Turn[], prefix: Turn[], suffix: Counts) {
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
    (old.items === turn.items || edits?.unchanged)
  if (unchanged) retainTurnAliases(old, turn)
  if (old.items === turn.items) {
    const cached = guidanceIdentities.get(old)
    if (cached) guidanceIdentities.set(turn, cached)
  } else if (edits) {
    edits.propagateGuidance(old, turn)
    edits.propagateSleep(old, turn)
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
