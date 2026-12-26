import BTree, { EmptyBTree } from 'sorted-btree'
import type {
  ProcessingBlock,
  RuntimeConversationTurn as Turn,
} from '../../../packages/chat-core/src/runtime-conversation'
import { nestWorkbenchProcessingBlocks } from '../../../packages/chat-core/src/workbench-message-reducer'
import type { ChatMessage, ChatProcessingBlock, ChatSubagentBlock } from '@/types/runtime'
import { isFlatHistory } from './mobileProcessingBlocks'
import { crossTurnParents, replaceBlockContents } from './mobileSubagents'
import type { TranscriptEdges } from './runtimeTranscript'

// Track flat links even after their owner arrives. A later read can replace
// the child turn without returning the earlier owner on the same page.
interface Child {
  turnId: string
  block: ProcessingBlock
  next?: Child
}
export interface PendingChildren {
  links: BTree<string, Child>
}

function key(session: number | undefined, id: string) {
  return JSON.stringify([session ?? 0, id])
}

export function pendingChildren(turns: Turn[], later?: PendingChildren): PendingChildren {
  let links: BTree<string, Child> = later?.links ?? EmptyBTree
  // Walk backward so earlier pages prepend to the existing child order.
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!
    if (!turn.id) continue
    for (let j = turn.items.length - 1; j >= 0; j--) {
      const item = turn.items[j]!
      if (item.type !== 'block') continue
      const block = item.block
      if (!block.parentToolUseId) continue
      const parent = key(turn.sessionOffset, block.parentToolUseId)
      links = links.with(parent, { turnId: turn.id, block, next: links.get(parent) }, true)
    }
  }
  return { links }
}

export function attachLaterChildren(
  turns: Turn[],
  history: PendingChildren | undefined,
  latest: PendingChildren | undefined,
  superseded: ReadonlySet<string>
) {
  if (!history?.links.size && !latest?.links.size) return turns
  let restored: Turn[] | undefined
  turns.forEach((turn, index) => {
    let items: Turn['items'] | undefined
    turn.items.forEach((item, slot) => {
      if (item.type !== 'block' || item.block.type !== 'subagent') return
      const owner = key(turn.sessionOffset, item.block.id)
      const children: ProcessingBlock[] = []
      for (const source of [history, latest]) {
        for (let link = source?.links.get(owner); link; link = link.next) {
          // The native turn merge handles children split inside the same turn.
          if (link.turnId !== turn.id && !superseded.has(link.turnId)) children.push(link.block)
        }
      }
      if (!children.length) return
      const [block] = nestWorkbenchProcessingBlocks([item.block, ...children])
      if (!block || block.type !== 'subagent' || block.id !== item.block.id) return
      items ??= turn.items.slice()
      items[slot] = { ...item, block }
    })
    if (!items) return
    restored ??= turns.slice()
    restored[index] = { ...turn, items }
  })
  return restored ?? turns
}

interface ParentSlot {
  index: number
  owner: string
}

// Record affected slots while indexing replay text. Unrelated tools and
// parent rows must not be traversed again to refresh one child.
export function parentUpdates(edges: TranscriptEdges | undefined, latest?: PendingChildren) {
  const previous = edges?.latestChildren
  if (!edges || (!previous?.links.size && !latest?.links.size)) return
  const targets = new Map<ChatMessage, ParentSlot[]>()
  function observe(message: ChatMessage, id: string, index: number) {
    if (!message.subtaskId) return
    const owner = key(message.sessionOffset, id)
    if (!previous?.links.has(owner) && !latest?.links.has(owner)) return
    const slots = targets.get(message) ?? []
    slots.push({ index, owner })
    targets.set(message, slots)
  }
  return { observe, targets }
}

// A partial reconnect may replace child output without returning its earlier
// owner. Update only that page's children, before replaying concurrent events.
export function refreshRetainedParent(
  row: ChatMessage,
  slots: ParentSlot[],
  previous: PendingChildren | undefined,
  latest: PendingChildren | undefined,
  refreshed: ReadonlyMap<string | null, Turn>,
  superseded: ReadonlySet<string>
) {
  if (!row.subtaskId || !row.blocks?.length || refreshed.has(row.subtaskId)) return row
  let blocks: ChatMessage['blocks']
  for (const { index, owner } of slots) {
    const block = row.blocks[index]!
    if (block.type !== 'subagent') continue
    const remove = new Set<string>()
    for (let link = previous?.links.get(owner); link; link = link.next) {
      if (refreshed.has(link.turnId) || superseded.has(link.turnId)) remove.add(link.block.id)
    }
    const children: ProcessingBlock[] = []
    for (let link = latest?.links.get(owner); link; link = link.next) {
      if (!superseded.has(link.turnId)) children.push(link.block)
    }
    if (!remove.size && !children.length) continue
    const retained = block.children?.filter(child => !remove.has(child.id))
    const [updated] = nestWorkbenchProcessingBlocks([{ ...block, children: retained }, ...children])
    if (updated?.type !== 'subagent' || updated.id !== block.id) continue
    blocks = replaceBlockContents(blocks ?? row.blocks, index, {
      ...block,
      children: updated.children,
    })
  }
  return blocks ? { ...row, blocks } : row
}

// Supersession can arrive after the child turn has rolled off the latest
// page. Its canonical source survives on the nested block, not the parent.
function retainedChildren(children: ProcessingBlock[], removed: ReadonlySet<string>) {
  let kept: ProcessingBlock[] | undefined
  children.forEach((child, index) => {
    if (removed.has(child.subtaskId)) {
      kept ??= children.slice(0, index)
      return
    }
    if (child.type === 'subagent' && child.children?.length) {
      const nested = retainedChildren(child.children, removed)
      if (nested !== child.children) {
        kept ??= children.slice(0, index)
        child = { ...child, children: nested }
      }
    }
    kept?.push(child)
  })
  return kept ?? children
}

// The snapshot reconciler already visits every block to preserve answer state.
// Only inspect nested output on a parent whose child turns were withdrawn.
export function withoutSupersededChildren(
  block: ChatSubagentBlock,
  index: number,
  blocks: ChatProcessingBlock[],
  removed: ReadonlySet<string>
) {
  if (!block.children?.length) return block
  const turns = crossTurnParents(blocks)?.get(index)
  if (!turns || !intersects(turns, removed)) return block
  const children = retainedChildren(block.children, removed)
  return children === block.children ? block : { ...block, children }
}

export function pruneRetainedParent(row: ChatMessage, removed: ReadonlySet<string>) {
  const source = row.blocks
  if (!source?.length || isFlatHistory(source)) return row
  const parents = crossTurnParents(source)
  if (!parents) return row
  let blocks = source
  for (const index of parents.keys()) {
    const block = source[index]!
    if (block.type !== 'subagent') continue
    const kept = withoutSupersededChildren(block, index, source, removed)
    if (kept !== block) blocks = replaceBlockContents(blocks, index, kept)
  }
  return blocks === source ? row : { ...row, blocks }
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a.size > b.size) return intersects(b, a)
  for (const id of a) if (b.has(id)) return true
  return false
}
