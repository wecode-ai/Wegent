import BTree from 'sorted-btree'
import type { GeneratedImageArtifact } from '../../../packages/chat-core/src/generated-images'
import { prepareToolImageGallery } from '../../../packages/collaboration/src/conversation/assistantImageGallery'
import type { ChatProcessingBlock, ChatToolBlock } from '@/types/runtime'
import { indexedView, ItemRows } from './transcriptRows'

// Source slots stay fixed when images finish out of order. Subtree counts
// let the viewport request a dense image index without shifting later rows.
interface ImageRange {
  count: number
  left?: ImageRange
  right?: ImageRange
  image?: GeneratedImageArtifact
}

function place(
  range: ImageRange | undefined,
  width: number,
  slot: number,
  image: GeneratedImageArtifact | undefined
): ImageRange | undefined {
  if (width === 1) return image ? { count: 1, image } : undefined
  const half = width / 2
  let left = range?.left
  let right = range?.right
  if (slot < half) left = place(left, half, slot, image)
  else right = place(right, half, slot - half, image)
  const count = (left?.count ?? 0) + (right?.count ?? 0)
  return count ? { left, right, count } : undefined
}

function imageAt(range: ImageRange, index: number): GeneratedImageArtifact {
  if (range.image) return range.image
  const left = range.left?.count ?? 0
  return index < left ? imageAt(range.left!, index) : imageAt(range.right!, index - left)
}

interface Candidate {
  image: GeneratedImageArtifact
  identities: Set<string>
}

interface Gallery {
  candidates: BTree<number, Candidate>
  owners: ItemRows<true>
  width: number
  range?: ImageRange
  images: GeneratedImageArtifact[]
}

export function projectImageRows(
  blocks: ChatProcessingBlock[],
  previous?: Gallery,
  changes?: { tools?: BTree<number, ChatToolBlock>; appended: number }
): Gallery {
  const candidates = previous?.candidates.clone() ?? new BTree<number, Candidate>()
  const owners = previous?.owners.clone() ?? new ItemRows<true>()
  const affected = new Set<number>()
  function update(slot: number, block: ChatProcessingBlock) {
    if (block.type !== 'tool' || block.toolName !== 'image_generation') return
    const old = candidates.get(slot)
    const { images, identities } = prepareToolImageGallery([block], 'Generated image')
    const image = images[0]
    if (!old && !image) return
    if (image) candidates.set(slot, { image, identities })
    else candidates.delete(slot)
    affected.add(slot)
    for (const key of new Set([...(old?.identities ?? []), ...identities])) {
      const before = owners.first(key)
      owners.set(key, slot, identities.has(key) ? true : undefined)
      const after = owners.first(key)
      if (before === after) continue
      if (before !== undefined) affected.add(before)
      if (after !== undefined) affected.add(after)
    }
  }
  if (previous && changes?.tools) {
    for (const [slot, tool] of changes.tools.entries()) update(slot, tool)
  }
  const start = previous && changes ? blocks.length - changes.appended : 0
  for (let slot = start; slot < blocks.length; slot++) update(slot, blocks[slot]!)
  if (!affected.size && previous) return previous

  let range = previous?.range
  let width = previous?.width ?? 1
  for (const slot of affected) {
    while (slot >= width) {
      if (range) range = { count: range.count, left: range }
      width *= 2
    }
    const candidate = candidates.get(slot)
    // PC registers the primary identity first, then saved-path aliases.
    // Even a hidden duplicate claims its aliases for subsequent images.
    const primary = candidate?.identities.values().next().value
    const image = primary && owners.first(primary) === slot ? candidate?.image : undefined
    range = place(range, width, slot, image)
  }
  const images = range ? indexedView([], index => imageAt(range!, index), range.count) : []
  return { candidates, owners, range, width, images }
}
