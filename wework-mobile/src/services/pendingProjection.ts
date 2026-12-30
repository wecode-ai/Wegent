import type { PendingEntry } from '@/domain/pendingWork'
import { mergePendingProjects, projectIssueKey } from '@/domain/pendingProjects'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import type { ConversationItem } from '@/types/runtime'
import { phoneOwned, reminderKey, type PendingArchive } from './pendingArchive'

type Store = 'local' | 'backend'
type Rows = { rows: PendingEntry[] }
const partitioned = new WeakMap<PendingEntry[], Record<Store, PendingEntry[]>>()

// A phone conversation may belong to a cloud issue. Partition by ownership, not transport.
function partition(rows: PendingEntry[]) {
  let result = partitioned.get(rows)
  if (!result) {
    result = { local: [], backend: [] }
    for (const row of rows) result[phoneOwned(row) ? 'local' : 'backend'].push(row)
    partitioned.set(rows, result)
  }
  return result
}

export function createTimeMerge(history = false) {
  let previous: { left: PendingEntry[]; right: PendingEntry[]; result: PendingEntry[] } | undefined
  return (left: PendingEntry[], right: PendingEntry[]) => {
    if (previous?.left === left && previous.right === right) return previous.result
    const result = mergeByTime(left, right, history)
    previous = { left, right, result }
    return result
  }
}

function mergeByTime(left: PendingEntry[], right: PendingEntry[], history = false) {
  if (!left.length) return right
  if (!right.length) return left
  const time = (row: PendingEntry) => (history ? row.answeredAt! : row.timestamp)
  const result: PendingEntry[] = []
  let i = 0,
    j = 0
  while (i < left.length || j < right.length)
    result.push(
      j === right.length || (i < left.length && time(left[i]) >= time(right[j]))
        ? left[i++]
        : right[j++]
    )
  return result
}

export class PendingProjection {
  readonly items = new Set<string>()
  readonly conversations = new Map<string, ConversationItem>()
  byId = new Map<string, PendingEntry>()
  readonly history = new Map<string, PendingEntry>()
  pending: PendingEntry[] = []
  past: PendingEntry[] = []
  deadline = Infinity
  private positions = new Map<string, number>()
  private inputs: PendingEntry[][] = []
  private projects?: PendingEntry[]
  constructor(
    private store: Store,
    private archive: PendingArchive | null,
    private userId: number
  ) {}

  // A verified question may differ only in its read-only state. Any change
  // affecting visibility, ownership or a saved draft needs normal reconciliation.
  unlock(previous: PendingEntry[], rows: PendingEntry[], slots: number[]) {
    const input = this.inputs.indexOf(previous)
    if (input < 0 || !this.archive || this.deadline <= Date.now()) return
    for (const slot of slots) {
      const row = rows[slot]
      if (
        this.byId.get(row.id) !== previous[slot] ||
        row.sharedRequest ||
        row.replyTarget === 'owner' ||
        this.archive.drafts.has(row.id) ||
        this.archive.handled.has(reminderKey(row))
      )
        return
    }
    this.inputs[input] = rows
    this.pending = this.pending.slice()
    for (const slot of slots) {
      const row = rows[slot]
      this.byId.set(row.id, row)
      this.pending[this.positions.get(row.id)!] = row
      if (row.conversation && !row.cached)
        this.conversations.set(runtimeTaskKey(row.conversation.address), row.conversation)
    }
  }

  update(
    runtime: Iterable<Rows>,
    projects: PendingEntry[] | undefined,
    running: ReadonlySet<string>,
    force: boolean,
    linked?: Iterable<Rows>
  ) {
    const archive = this.archive
    if (!archive) return false
    const inputs: PendingEntry[][] = []
    for (const batch of runtime) {
      const rows = partition(batch.rows)[this.store]
      if (rows.length) inputs.push(rows)
    }
    if (linked) for (const batch of linked) if (batch.rows.length) inputs.push(batch.rows)
    if (
      !force &&
      this.deadline > Date.now() &&
      this.projects === projects &&
      this.inputs.length === inputs.length &&
      inputs.every((rows, i) => rows === this.inputs[i])
    )
      return false
    this.inputs = inputs
    this.projects = projects
    const rows = inputs.flat()
    this.items.clear()
    for (const row of projects ?? [])
      if (row.issue && row.projectItem && !row.hasPendingIssueInput)
        this.items.add(projectIssueKey(row.issue))
    this.conversations.clear()
    for (const row of rows)
      if (row.conversation && !row.cached && row.answeredAt == null)
        this.conversations.set(runtimeTaskKey(row.conversation.address), row.conversation)
    const all = mergePendingProjects(rows, projects ?? [], this.userId, running)
    const settled = all.filter(row => row.answeredAt != null)
    if (settled.length) archive.archive(settled)
    const previousOrder = this.byId.values()
    let stable = true
    const next = new Map<string, PendingEntry>()
    this.deadline = Infinity
    const now = Date.now()
    for (const row of all) {
      const deadline = row.block?.renderPayload.expiresAtUnixMs
      if (
        row.answeredAt != null ||
        (deadline && deadline <= now) ||
        archive.handled.has(reminderKey(row))
      )
        continue
      archive.reconcile(row)
      if (stable) {
        const prior = previousOrder.next().value
        stable = prior?.id === row.id && prior.timestamp === row.timestamp
      }
      next.set(row.id, row)
      if (deadline) this.deadline = Math.min(this.deadline, deadline)
    }
    this.byId = next
    this.history.clear()
    for (const row of archive.history) if (!this.byId.has(row.id)) this.history.set(row.id, row)
    for (const [id, { row }] of archive.drafts)
      if (!this.byId.has(id) && !this.history.has(id) && row.answeredAt != null)
        this.history.set(id, row)
    // Unlocking existing questions does not change their order or the history.
    this.pending =
      stable && this.pending.length === next.size
        ? this.pending.map(row => next.get(row.id)!)
        : [...next.values()].sort((a, b) => b.timestamp - a.timestamp)
    if (!stable || this.positions.size !== next.size) {
      this.positions.clear()
      this.pending.forEach((row, i) => this.positions.set(row.id, i))
    }
    if (
      this.history.size !== this.past.length ||
      this.past.some(row => this.history.get(row.id) !== row)
    )
      this.past = [...this.history.values()].sort((a, b) => b.answeredAt! - a.answeredAt!)
    return !!settled.length
  }
}
