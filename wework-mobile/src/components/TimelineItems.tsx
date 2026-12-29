import { memo, type ReactNode } from 'react'
import { itemRanges, type ItemRange } from '@/domain/transcriptRows'

type Anchors = (id: string) => number | undefined
type RenderItem<T> = (item: T, last: boolean, anchors?: Anchors) => ReactNode

// Transparent branches keep the native scroll and layout hierarchy unchanged.
function ItemBranch<T>({
  node,
  render,
  live,
  anchors,
}: {
  node: ItemRange<T>
  render: RenderItem<T>
  live: boolean
  anchors?: Anchors
}): ReactNode {
  if ('item' in node) return render(node.item, live && node.last, anchors)
  return node.children.map(child => (
    <MemoBranch key={child.key} node={child} render={render} live={live} anchors={anchors} />
  ))
}
// Appending creates a new anchor lookup, but shared immutable branches
// keep their original positions. Only changed nodes need the new lookup.
const MemoBranch = memo(
  ItemBranch,
  (before, after) =>
    before.node === after.node && before.render === after.render && before.live === after.live
) as typeof ItemBranch

export function renderItems<T extends { id: string }>(
  items: T[],
  render: RenderItem<T>,
  {
    live = true,
    position,
    keyOf,
    anchors,
  }: {
    live?: boolean
    position?: (item: T) => number | undefined
    keyOf?: (item: T) => string
    anchors?: Anchors
  }
) {
  return itemRanges(items, position, keyOf).map(node => (
    <MemoBranch key={node.key} node={node} render={render} live={live} anchors={anchors} />
  ))
}
