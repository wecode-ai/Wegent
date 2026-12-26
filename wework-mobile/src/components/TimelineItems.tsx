import { memo, type ReactNode } from 'react'
import { itemRanges, type ItemRange } from '@/domain/transcriptRows'

type RenderItem<T> = (item: T, last: boolean) => ReactNode

// Transparent branches keep the native scroll and layout hierarchy unchanged.
function ItemBranch<T>({
  node,
  render,
  live,
}: {
  node: ItemRange<T>
  render: RenderItem<T>
  live: boolean
}): ReactNode {
  if ('item' in node) return render(node.item, live && node.last)
  return node.children.map(child => (
    <MemoBranch key={child.key} node={child} render={render} live={live} />
  ))
}
const MemoBranch = memo(ItemBranch) as typeof ItemBranch

export function renderItems<T extends { id: string }>(
  items: T[],
  render: RenderItem<T>,
  {
    live = true,
    position,
    keyOf,
  }: {
    live?: boolean
    position?: (item: T) => number | undefined
    keyOf?: (item: T) => string
  }
) {
  return itemRanges(items, position, keyOf).map(node => (
    <MemoBranch key={node.key} node={node} render={render} live={live} />
  ))
}
