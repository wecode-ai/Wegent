import { useCallback, useState, type ReactNode } from 'react'
import { useIsDesktop } from '@/hooks/useIsDesktop'

const VISIBLE_ROWS = 8
const OVERSCAN = 3

export function ModelOptionWindow({
  count,
  renderRow,
}: {
  count: number
  renderRow: (index: number, height: number) => ReactNode
}) {
  const rowHeight = useIsDesktop() ? 40 : 44
  const [topRow, setTopRow] = useState(0)
  const updateTopRow = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) setTopRow(Math.floor(node.scrollTop / rowHeight))
    },
    [rowHeight]
  )
  const first = Math.max(0, Math.min(topRow, count - VISIBLE_ROWS) - OVERSCAN)
  const length = Math.min(count - first, VISIBLE_ROWS + 2 * OVERSCAN)
  return (
    <div
      ref={updateTopRow}
      className="min-h-0 overflow-y-auto overscroll-contain px-1"
      style={{ maxHeight: rowHeight * VISIBLE_ROWS }}
      onScroll={event => updateTopRow(event.currentTarget)}
    >
      <div style={{ height: count * rowHeight, paddingTop: first * rowHeight }}>
        {Array.from({ length }, (_, offset) => renderRow(first + offset, rowHeight))}
      </div>
    </div>
  )
}
