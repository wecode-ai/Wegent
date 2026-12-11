import { OrderedItemList } from './orderedItemList'
import { ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT } from './personalHomeGroupLayout'

export const ROWS_PER_BLOCK = 5
const BLOCK_HEIGHT = ROWS_PER_BLOCK * ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT

type Span = { start: number; end: number; height: number; measured?: boolean }
const key = (start: number): Span => ({ start, end: start, height: 0 })
const estimate = (start: number, end: number): Span => ({
  start,
  end,
  height: (end - start) * BLOCK_HEIGHT,
})

/** Unmeasured blocks share ranges; measured blocks split only their containing range. */
export class PersonalIssueBlockLayout {
  readonly rows: number
  private readonly spans: OrderedItemList<Span>

  constructor(rows: number, spans?: OrderedItemList<Span>) {
    this.rows = rows
    this.spans =
      spans ??
      new OrderedItemList(
        (left, right) => left.start - right.start,
        span => span.height
      )
    if (!spans) this.append(0, rows)
  }

  get count() {
    return Math.ceil(this.rows / ROWS_PER_BLOCK)
  }
  get height() {
    return this.spans.totalWeight
  }

  private spanIndex(index: number) {
    return this.spans.lowerBoundIndex(key(index + 1)) - 1
  }

  offsetAt(index: number): number {
    if (index >= this.count) return this.height
    if (index <= 0) return 0
    const position = this.spanIndex(index)
    const span = this.spans.getAt(position)!
    return this.spans.weightBefore(position) + (index - span.start) * BLOCK_HEIGHT
  }

  indexAt(offset: number): number {
    const position = this.spans.indexAtWeight(offset)
    const span = this.spans.getAt(position)
    if (!span) return -1
    return Math.max(
      span.start,
      Math.min(
        span.end - 1,
        span.start + Math.floor((offset - this.spans.weightBefore(position)) / BLOCK_HEIGHT)
      )
    )
  }

  resize(rows: number): PersonalIssueBlockLayout {
    if (rows === this.rows) return this
    const spans = this.spans.snapshot()
    const fullBlocks = Math.floor(Math.min(rows, this.rows) / ROWS_PER_BLOCK)
    // The partial tail changes its membership on either append or removal.
    if (fullBlocks === 0) spans.clear()
    else {
      const last = this.spanIndex(fullBlocks - 1)
      const span = spans.getAt(last)!
      spans.truncate(last + 1)
      if (span.end > fullBlocks) spans.insert(estimate(span.start, fullBlocks))
    }
    const next = new PersonalIssueBlockLayout(rows, spans)
    next.append(fullBlocks, rows)
    return next
  }

  private append(start: number, rows: number) {
    const fullBlocks = Math.floor(rows / ROWS_PER_BLOCK)
    if (start < fullBlocks) {
      const last = this.spans.getAt(this.spans.size - 1)
      if (last && !last.measured && last.end === start) {
        this.spans.insert(estimate(last.start, fullBlocks))
      } else this.spans.insert(estimate(start, fullBlocks))
    }
    const remaining = rows % ROWS_PER_BLOCK
    if (remaining)
      this.spans.insert({
        start: fullBlocks,
        end: fullBlocks + 1,
        height: remaining * ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT,
      })
  }

  isMeasured(index: number): boolean {
    return Boolean(this.spans.getAt(this.spanIndex(index))?.measured)
  }

  measure(index: number, rows: number, height: number): PersonalIssueBlockLayout {
    if (
      index < 0 ||
      index >= this.count ||
      height <= 0 ||
      rows !== Math.min(ROWS_PER_BLOCK, this.rows - index * ROWS_PER_BLOCK)
    )
      return this
    const position = this.spanIndex(index)
    const span = this.spans.getAt(position)!
    const previous = span.end - span.start === 1 ? span.height : BLOCK_HEIGHT
    if (span.measured && height === previous) return this
    const spans = this.spans.snapshot()
    spans.remove(span)
    if (span.start < index) spans.insert(estimate(span.start, index))
    spans.insert({ start: index, end: index + 1, height, measured: true })
    if (index + 1 < span.end) spans.insert(estimate(index + 1, span.end))
    return new PersonalIssueBlockLayout(this.rows, spans)
  }
}
