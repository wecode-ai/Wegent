import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'
import type {
  RuntimeConversationItem as Item,
  RuntimeConversationTurn as Turn,
} from './runtime-conversation'

interface Aliases {
  users: string[]
  assistants: string[]
}

const identities = new WeakMap<Turn, Aliases>()

// Interaction IDs are turn-scoped and child agents can resume across turns.
function hasAssistantAlias(item: Item) {
  return (
    item.type === 'assistant_text' ||
    (item.type === 'block' &&
      item.block.type !== 'subagent' &&
      !(item.block.type === 'tool' && item.block.toolName === 'request_user_input'))
  )
}

export function preservesBlockAlias(before: Item, after: Extract<Item, { type: 'block' }>) {
  return (
    before.type !== 'user_message' &&
    before.id === after.id &&
    hasAssistantAlias(before) === hasAssistantAlias(after)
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
  const ids = { users: Array.from(users), assistants }
  identities.set(turn, ids)
  return ids
}

export function runtimeConversationTurnClientUserMessageIds(turn: Turn) {
  return aliases(turn).users
}

export function runtimeConversationTurnAssistantItemIds(turn: Turn) {
  return aliases(turn).assistants
}

export function retainTurnAliases(before: Turn, after: Turn) {
  const ids = identities.get(before)
  if (ids) identities.set(after, ids)
}

function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

function sameAliases(before: Turn, after: Turn) {
  const a = aliases(before)
  const b = aliases(after)
  return a === b || (sameIds(a.users, b.users) && sameIds(a.assistants, b.assistants))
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

  update(turn: Turn, delta: number) {
    const ids = aliases(turn)
    if (turn.id) this.change(turn.id, delta)
    for (const id of ids.users) this.change(id, delta)
    for (const id of ids.assistants) this.change(id, delta)
  }
}

// Only the first turn can overlap an older page without a full reconciliation.
const tails = new WeakMap<Turn[], Counts>()

function positioned(turn: Turn): turn is Turn & { position: number; id: string } {
  return Boolean(turn.id) && Number.isSafeInteger(turn.position)
}

function extendTail(turns: Turn[], suffix?: Counts) {
  if (!positioned(turns[0]) || !positioned(turns[turns.length - 1])) return
  let previous = turns[0].position
  const ids = suffix?.fork() ?? new Counts()
  for (let index = 1; index < turns.length; index++) {
    const turn = turns[index]
    if (!positioned(turn) || turn.position <= previous || ids.count(turn.id)) return
    previous = turn.position
    ids.update(turn, 1)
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
    if (turn.id !== old.id || turn.position !== old.position) return true
    if (index && !sameAliases(old, turn)) {
      if (next === ids) next = ids.fork()
      next.update(old, -1)
      next.update(turn, 1)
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
    if (
      !positioned(turn) ||
      turn.position > first.position ||
      (turn.position === first.position && turn.id !== first.id) ||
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

export function retainHistoryForReplacement(before: Turn[], after: Turn[], index: number) {
  const ids = tails.get(before)
  if (!ids) return
  const old = before[index]
  const turn = after[index]
  if (turn.position !== old.position || turn.id !== old.id) return
  if (!index || sameAliases(old, turn)) {
    tails.set(after, ids)
    return
  }
  const next = ids.fork()
  next.update(old, -1)
  next.update(turn, 1)
  tails.set(after, next)
}
