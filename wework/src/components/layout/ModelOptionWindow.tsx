import { useState, type ReactNode } from 'react'

const ROW_HEIGHT = 40
const VISIBLE_ROWS = 8
const OVERSCAN = 3

export function ModelOptionWindow({
  count,
  renderRow,
}: {
  count: number
  renderRow: (index: number, height: number) => ReactNode
}) {
  const [topRow, setTopRow] = useState(0)
  const first = Math.max(0, Math.min(topRow, count - VISIBLE_ROWS) - OVERSCAN)
  const length = Math.min(count - first, VISIBLE_ROWS + 2 * OVERSCAN)
  return (
    <div
      className="min-h-0 overflow-y-auto overscroll-contain px-1"
      style={{ maxHeight: ROW_HEIGHT * VISIBLE_ROWS }}
      onScroll={event => setTopRow(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}
    >
      <div style={{ height: count * ROW_HEIGHT, paddingTop: first * ROW_HEIGHT }}>
        {Array.from({ length }, (_, offset) => renderRow(first + offset, ROW_HEIGHT))}
      </div>
    </div>
  )
}
