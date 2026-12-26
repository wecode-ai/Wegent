import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'
import type { RuntimeTurnNavigationItem } from '@wegent/chat-core/runtime'
import type { RuntimeConversationTurn } from '@/types/workbench'
import { findClientUserTurn } from './runtimeConversationTurns'
import type { HandoffSegmentRecord } from '@/types/api'

const handoffStateOrder = {
  pending_launch: 0,
  running: 1,
  recovery_required: 2,
  failed: 3,
  completed: 4,
}

function retryAttempt(segment: HandoffSegmentRecord): number {
  const attempt = (segment.handoffMeta as { retryAttempt?: unknown } | null)?.retryAttempt
  return typeof attempt === 'number' && Number.isSafeInteger(attempt) ? attempt : 0
}

function retryMessageId(segment: HandoffSegmentRecord) {
  const id = (segment.handoffMeta as { retryClientMessageId?: unknown } | null)
    ?.retryClientMessageId
  return typeof id === 'string' && id ? id : undefined
}

function shouldReplaceSegment(a: HandoffSegmentRecord, b: HandoffSegmentRecord): boolean {
  if (a.segmentId !== b.segmentId || a.endedAt != null) return false
  const attemptDelta = retryAttempt(b) - retryAttempt(a)
  if (attemptDelta !== 0) return attemptDelta > 0
  if (a.firstTurnId && b.firstTurnId !== a.firstTurnId) return false
  if (a.nativeSessionId && b.nativeSessionId !== a.nativeSessionId) return false
  const stateDelta = handoffStateOrder[b.executionState] - handoffStateOrder[a.executionState]
  if (stateDelta !== 0) return stateDelta > 0
  return (
    a.nativeSessionId !== b.nativeSessionId ||
    a.firstTurnId !== b.firstTurnId ||
    a.sourceClientMessageId !== b.sourceClientMessageId ||
    a.startOrdinal !== b.startOrdinal ||
    a.endedAt !== b.endedAt ||
    a.endOrdinal !== b.endOrdinal
  )
}

interface Divider {
  segment: HandoffSegmentRecord
  previousSessionId: string | null
}

type Anchors = BTree<string, readonly Divider[]>

function updateAnchor(tree: Anchors, key: string, seq: number, divider?: Divider) {
  const entries = (tree.get(key) ?? []).filter(entry => entry.segment.segmentSeq !== seq)
  if (divider) entries.push(divider)
  if (entries.length)
    tree.set(
      key,
      entries.sort((a, b) => a.segment.segmentSeq - b.segment.segmentSeq)
    )
  else tree.delete(key)
}

// A complete sequence range needs only its count. Split ranges with gaps so
// virtual rows can find the nth cached segment without enumerating every key.
interface SegmentRange {
  count: number
  left?: SegmentRange
  right?: SegmentRange
}

function insertSequence(range: SegmentRange | undefined, span: number, seq: number): SegmentRange {
  const count = (range?.count ?? 0) + 1
  if (count === span) return { count }
  const half = span / 2
  return seq < half
    ? { count, left: insertSequence(range?.left, half, seq), right: range?.right }
    : { count, left: range?.left, right: insertSequence(range?.right, half, seq - half) }
}

function sequenceAt(range: SegmentRange, span: number, position: number): number {
  if (range.count === span) return position
  const left = range.left?.count ?? 0
  const half = span / 2
  if (range.left && position < left) return sequenceAt(range.left, half, position)
  if (!range.right) throw new RangeError('Missing handoff segment')
  return half + sequenceAt(range.right, half, position - left)
}

// Copy-on-write snapshots keep old renders stable even when pages arrive out of order.
export class RuntimeHandoffIndex {
  private order: SegmentRange
  private span: number

  private readonly replacedTurns: BTree<string, number>
  private readonly records: BTree<number, HandoffSegmentRecord>
  readonly byMessage: Anchors
  readonly byTurn: Anchors

  constructor(previous?: RuntimeHandoffIndex) {
    this.span = previous?.span ?? 1
    this.order = previous?.order ?? { count: 0 }
    this.replacedTurns = previous?.replacedTurns.clone() ?? EmptyBTree.clone()
    this.records = previous?.records.clone() ?? EmptyBTree.clone()
    this.byMessage = previous?.byMessage.clone() ?? EmptyBTree.clone()
    this.byTurn = previous?.byTurn.clone() ?? EmptyBTree.clone()
  }

  get length() {
    return this.records.size
  }

  get active() {
    const last = this.records.maxKey()
    return last === undefined ? undefined : this.records.get(last)
  }

  get complete() {
    return this.records.maxKey() === this.length - 1
  }

  at(position: number) {
    if (!Number.isSafeInteger(position) || position < 0 || position >= this.length) return undefined
    return this.records.get(this.complete ? position : sequenceAt(this.order, this.span, position))
  }

  private insertPosition(seq: number) {
    while (seq >= this.span) {
      this.order = { count: this.order.count, left: this.order }
      this.span *= 2
    }
    this.order = insertSequence(this.order, this.span, seq)
  }

  values() {
    return this.records.values()
  }

  mergeAlias(other: RuntimeHandoffIndex, retired: Set<string>) {
    let next = this.merge(other.values(), retired)
    // Aliases may already agree on the newest attempt while only one of
    // them observed the preceding failures and their navigation identities.
    for (const [key, seq] of other.replacedTurns.entries()) {
      if (next.replacedTurns.has(key)) continue
      if (next.records.get(seq)?.segmentId !== other.records.get(seq)?.segmentId) continue
      if (next === this) next = new RuntimeHandoffIndex(this)
      next.replacedTurns.set(key, seq)
    }
    return next
  }

  merge(
    incoming: Iterable<HandoffSegmentRecord>,
    retired?: Set<string>,
    loaded?: RuntimeConversationTurn[]
  ): RuntimeHandoffIndex {
    let next: RuntimeHandoffIndex | undefined
    for (const segment of incoming) {
      const seq = segment.segmentSeq
      if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError('Invalid handoff sequence')
      const old = (next ?? this).records.get(seq)
      // A retry replaces only the failed first turn, even if an older page arrives last.
      if (old && old.segmentId === segment.segmentId && old.firstTurnId !== segment.firstTurnId) {
        const delta = retryAttempt(segment) - retryAttempt(old)
        const replaced = delta > 0 ? old : delta < 0 ? segment : undefined
        if (replaced?.firstTurnId) {
          retired?.add(replaced.firstTurnId)
          const key = 'turn:' + replaced.firstTurnId
          if ((next ?? this).replacedTurns.get(key) !== seq) {
            next ??= new RuntimeHandoffIndex(this)
            next.replacedTurns.set(key, seq)
            const messageId = retryMessageId(replaced) ?? replaced.sourceClientMessageId
            if (messageId) next.replacedTurns.set('message:' + messageId, seq)
            // Codex turn/start binds a native ID different from the launch ID.
            if (loaded && messageId && replaced.runtime === 'codex') {
              const bound = loaded[findClientUserTurn(loaded, messageId)]?.id
              if (bound && bound !== segment.firstTurnId && bound !== old.firstTurnId) {
                retired?.add(bound)
                next.replacedTurns.set('turn:' + bound, seq)
              }
            }
          }
        }
      }
      if (old && !shouldReplaceSegment(old, segment)) continue
      next ??= new RuntimeHandoffIndex(this)
      if (old) next.index(old, false)
      else next.insertPosition(seq)
      next.records.set(seq, segment)
      next.index(segment, true)
      if (old?.nativeSessionId !== segment.nativeSessionId) {
        const successor = next.records.get(seq + 1)
        if (successor) next.index(successor, true)
      }
    }
    return next ?? this
  }

  retiredAttempt(id: string) {
    return this.replacedTurns.size > 0 && this.replacedTurns.has('turn:' + id)
  }

  // Late pages and device aliases can first reveal a native ID after retry.
  collectRetiredNativeTurns(rows: RuntimeConversationTurn[] | undefined, retired: Set<string>) {
    if (!rows || !this.replacedTurns.size) return
    for (const turn of rows) {
      if (!turn.id) continue
      if (this.retiredAttempt(turn.id)) retired.add(turn.id)
      if (!turn.clientUserMessageId) continue
      const seq = this.replacedTurns.get('message:' + turn.clientUserMessageId)
      if (seq !== undefined && this.records.get(seq)?.runtime === 'codex') retired.add(turn.id)
    }
  }

  // An already opened navigation page can outlive several retries. Keep its
  // global position and prompt, but resolve the latest turn before rendering.
  reconcileNavigation(items: RuntimeTurnNavigationItem[]) {
    if (!this.replacedTurns.size || !items.length) return items
    let updated: RuntimeTurnNavigationItem[] | undefined
    items.forEach((item, index) => {
      // Codex supplies a turn ID. Shell history uses the client message ID.
      const seq =
        (item.turnId ? this.replacedTurns.get('turn:' + item.turnId) : undefined) ??
        this.replacedTurns.get('message:' + (item.userMessageId ?? item.id))
      const replacement = seq === undefined ? undefined : this.records.get(seq)
      const turnId = replacement?.firstTurnId
      if (!turnId || turnId === item.turnId) return
      updated ??= items.slice()
      const userMessageId = replacement?.runtime === 'codex' ? retryMessageId(replacement) : null
      updated[index] = { ...item, id: turnId, turnId, userMessageId, responsePreview: null }
    })
    return updated ?? items
  }

  private index(segment: HandoffSegmentRecord, add: boolean) {
    const seq = segment.segmentSeq
    if (!seq) return
    const divider = add
      ? { segment, previousSessionId: this.records.get(seq - 1)?.nativeSessionId ?? null }
      : undefined
    const retry = retryMessageId(segment)
    if (segment.sourceClientMessageId)
      updateAnchor(this.byMessage, segment.sourceClientMessageId, seq, divider)
    if (retry && retry !== segment.sourceClientMessageId)
      updateAnchor(this.byMessage, retry, seq, divider)
    if (segment.firstTurnId) updateAnchor(this.byTurn, segment.firstTurnId, seq, divider)
  }
}
