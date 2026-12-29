import BTree, { EmptyBTree } from 'sorted-btree'
import { insertMissingOrderedEntries } from '../../../packages/chat-core/src/ordered-conversation-entries'
import {
  appendHistory,
  prependHistory,
} from '../../../packages/chat-core/src/runtime-history-pages'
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
  id: string
  turnId: string
  block: ProcessingBlock
  agent?: string
  embedded?: boolean
}
export interface PendingChildren {
  links: BTree<string, Child[]>
  parents: BTree<string, string>
  flatTurns: BTree<string, boolean>
}

function key(session: number | undefined, id: string) {
  return JSON.stringify([session ?? 0, id])
}

export function pendingChildren(turns: Turn[], later?: PendingChildren): PendingChildren {
  const page = new Map<string, Child[]>()
  let flatTurns: BTree<string, boolean> = later?.flatTurns ?? EmptyBTree
  let parents: BTree<string, string> = later?.parents ?? EmptyBTree
  function index(
    block: ProcessingBlock,
    turnId: string,
    session: number | undefined,
    nestedParent?: string
  ) {
    const parentId = block.parentToolUseId ?? nestedParent
    if (parentId && parentId !== block.id) {
      const parent = key(session, parentId)
      const child: Child = { id: block.id, turnId, block, embedded: nestedParent !== undefined }
      if (!child.embedded && !flatTurns.has(turnId)) flatTurns = flatTurns.with(turnId, true)
      if (block.type === 'subagent') {
        child.agent = key(session, block.id)
        parents = parents.with(child.agent, parent, true)
      }
      const children = page.get(parent)
      if (children) children.push(child)
      else page.set(parent, [child])
    }
    // A nested agent may own flat output on a different page. Its block
    // already travels with its parent, so only index the ownership edge.
    if (block.type === 'subagent' && block.children) {
      for (const nested of block.children) {
        if (nested.type === 'subagent') index(nested, turnId, session, block.id)
      }
    }
  }
  for (const turn of turns) {
    if (!turn.id) continue
    for (const item of turn.items) {
      if (item.type === 'block') index(item.block, turn.id, turn.sessionOffset)
    }
  }
  let links: BTree<string, Child[]> = later?.links ?? EmptyBTree
  for (const [parent, children] of page) {
    links = links.with(parent, prependHistory(children, links.get(parent) ?? [], 0), true)
  }
  return { links, parents, flatTurns }
}

// A verified overlap preserves the older cursor. The prefix leaving the
// latest page is now between previously fetched history and that overlap.
export function advanceChildHistory(
  previous: TranscriptEdges,
  firstId: string,
  refreshed: TranscriptEdges['latest']
) {
  const { olderChildren, latestChildren } = previous
  const moved = new Set<string>()
  for (const id of previous.latest.keys()) {
    if (id === firstId) break
    if (id && !refreshed.has(id)) moved.add(id)
  }
  if (!moved.size || !latestChildren?.links.size) return { olderChildren, moved }
  return { olderChildren: moveChildLinks(latestChildren, olderChildren, moved, 'append'), moved }
}

export function moveChildLinks(
  source: PendingChildren,
  target: PendingChildren | undefined,
  turns: Pick<ReadonlySet<string>, 'has'>,
  order: 'append' | 'merge'
) {
  let links: BTree<string, Child[]> = target?.links ?? EmptyBTree
  let parents: BTree<string, string> = target?.parents ?? EmptyBTree
  let flatTurns: BTree<string, boolean> = target?.flatTurns ?? EmptyBTree
  for (const [parent, children] of source.links.entries()) {
    const prefix = children.filter(child => {
      if (!turns.has(child.turnId)) return false
      if (!child.embedded && !flatTurns.has(child.turnId))
        flatTurns = flatTurns.with(child.turnId, true)
      if (child.agent) parents = parents.with(child.agent, parent, true)
      return true
    })
    if (!prefix.length) continue
    const current = links.get(parent) ?? []
    const joined =
      order === 'append'
        ? appendHistory(current, prefix)
        : restoreLinkOrder(children, current, prefix)
    links = links.with(parent, joined, true)
  }
  return { links, parents, flatTurns }
}

// Only the latest page can omit active output. Keep its previous neighbors
// as ordering witnesses, without restoring withdrawn siblings.
function restoreLinkOrder(previous: Child[], current: Child[], missing: Child[]) {
  if (!current.length) return missing
  const kept = new Set(missing)
  const present = new Set(current.map(link => link.id))
  const anchors = previous.filter(link => kept.has(link) || present.has(link.id))
  return anchors.length === missing.length
    ? prependHistory(missing, current, 0)
    : insertMissingOrderedEntries(current, anchors)
}

// Follow only reachable owners. Set iteration visits newly discovered
// agents once, including when the protocol repeats a parent or forms a cycle.
function linkedBlocks(
  owners: Set<string>,
  sources: (PendingChildren | undefined)[],
  superseded: ReadonlySet<string>
) {
  const blocks: ProcessingBlock[] = []
  for (const owner of owners) {
    for (const source of sources) {
      for (const link of source?.links.get(owner) ?? []) {
        if (superseded.has(link.turnId)) continue
        if (link.agent) owners.add(link.agent)
        if (!link.embedded) blocks.push(link.block)
      }
    }
  }
  return blocks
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
      if (item.type !== 'block' || item.block.type !== 'subagent' || item.block.parentToolUseId)
        return
      const owner = key(turn.sessionOffset, item.block.id)
      const children = linkedBlocks(new Set([owner]), [history, latest], superseded)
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
  const earlier = edges?.olderChildren
  const watchRetained = !!(previous?.flatTurns.size || latest?.flatTurns.size)
  if (!edges || (!previous?.links.size && !latest?.links.size && !earlier?.links.size)) return
  const ancestors = new Set<string>()
  const parents = edges.olderChildren?.parents
  if (parents?.size) {
    for (const source of [previous, latest]) {
      for (const child of source?.links.keys() ?? []) {
        let parent = parents.get(child)
        while (parent && !ancestors.has(parent)) {
          ancestors.add(parent)
          parent = parents.get(parent)
        }
      }
    }
  }
  const targets = new Map<ChatMessage, ParentSlot[]>()
  function affected(owner: string, refreshed: boolean) {
    return (
      previous?.links.has(owner) ||
      latest?.links.has(owner) ||
      ancestors.has(owner) ||
      (refreshed && earlier?.links.has(owner))
    )
  }
  function observe(message: ChatMessage, id: string, index: number, refreshed: boolean) {
    const owner = key(message.sessionOffset, id)
    if (!affected(owner, refreshed)) return
    const slots = targets.get(message) ?? []
    slots.push({ index, owner })
    targets.set(message, slots)
  }
  return { observe, targets, affected, watchRetained, edges }
}

// Remove links owned by the replaced page even when the parent is also in
// that page. Otherwise live recovery can restore the withdrawn children.
export function refreshRetainedParent(
  row: ChatMessage,
  updates: NonNullable<ReturnType<typeof parentUpdates>>,
  page: TranscriptEdges,
  preserved: ReadonlySet<string> | undefined,
  superseded: ReadonlySet<string>
) {
  const slots = updates.targets.get(row)
  if (!slots || !row.subtaskId || !row.blocks?.length) return row
  const refreshed = page.latest.has(row.subtaskId)
  const sources = [updates.edges.latestChildren]
  if (refreshed) sources.push(updates.edges.olderChildren)
  let blocks: ChatMessage['blocks']
  for (const { index, owner } of slots) {
    const block = row.blocks[index]!
    if (block.type !== 'subagent') continue
    const owners = new Set<string>()
    function retain(agent: ChatSubagentBlock, parent: string): ChatSubagentBlock {
      owners.add(parent)
      if (!agent.children?.length) return agent
      const remove = new Set<string>()
      for (const source of sources) {
        for (const link of source?.links.get(parent) ?? []) {
          // Native rollback removes the turn itself, without a supersession
          // marker. Only links in the verified prefix precede this snapshot.
          if (
            page.latest.has(link.turnId) ||
            superseded.has(link.turnId) ||
            (preserved && !preserved.has(link.turnId))
          )
            remove.add(link.block.id)
        }
      }
      const children = reconcileChildren(agent.children, child => {
        if (remove.has(child.id)) return
        if (child.type !== 'subagent') return child
        const nested = key(row.sessionOffset, child.id)
        return updates.affected(nested, refreshed) ? retain(child, nested) : child
      })
      return children === agent.children ? agent : { ...agent, children }
    }
    const retained = retain(block, owner)
    const children = linkedBlocks(owners, [page.latestChildren], superseded)
    if (retained === block && !children.length) continue
    const [updated] = nestWorkbenchProcessingBlocks([retained, ...children])
    if (updated?.type !== 'subagent' || updated.id !== block.id) continue
    blocks = replaceBlockContents(blocks ?? row.blocks, index, {
      ...block,
      children: updated.children,
    })
  }
  return blocks ? { ...row, blocks } : row
}

function reconcileChildren(
  children: ProcessingBlock[],
  visit: (block: ProcessingBlock) => ProcessingBlock | undefined
) {
  let kept: ProcessingBlock[] | undefined
  children.forEach((child, index) => {
    const next = visit(child)
    if (next !== child) kept ??= children.slice(0, index)
    if (next) kept?.push(next)
  })
  return kept ?? children
}

// Supersession can arrive after the child turn has rolled off the latest
// page. Its canonical source survives on the nested block, not the parent.
function retainedChildren(
  children: ProcessingBlock[],
  removed: ReadonlySet<string>
): ProcessingBlock[] {
  return reconcileChildren(children, child => {
    if (removed.has(child.subtaskId)) return
    if (child.type === 'subagent' && child.children?.length) {
      const nested = retainedChildren(child.children, removed)
      if (nested !== child.children) return { ...child, children: nested }
    }
    return child
  })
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
