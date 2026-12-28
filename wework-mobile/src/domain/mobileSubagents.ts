import BTree, { EmptyBTree } from 'sorted-btree'
import {
  mergeProcessingBlockUpdate,
  nestWorkbenchProcessingBlocks,
  projectWorkbenchSubagentActivity,
  type WorkbenchProcessingBlock,
} from '../../../packages/chat-core/src/workbench-message-reducer'
import type {
  ChatMessage,
  ChatNarrativeBlock,
  ChatProcessingBlock,
  ChatSubagentBlock,
  ChatToolBlock,
  RuntimeTranscriptMessage,
} from '@/types/runtime'
import {
  applyMobileBlockUpdate,
  type BlockUpdates,
  isActiveStatus,
  isTerminalBlockStatus,
  mergeToolSnapshot,
  normalizeBlock,
  sameNativeSubagent,
} from './mobileProcessingBlocks'
import type { ProcessingBlock } from '../../../packages/chat-core/src/runtime-conversation'
import { appendHistory } from '../../../packages/chat-core/src/runtime-history-pages'
import { preserveProcessingBlockTiming } from '../../../packages/chat-core/src/runtime-turn-helpers'
import { normalizeToolName } from '../../../packages/chat-core/src/runtime-stream-helpers'
import { isRequestUserInputBlock } from '../../../packages/chat-core/src/runtime-user-input'
import { AppendablePositions, createIndexedEditor, ItemRows } from './transcriptRows'

export function mobileSubagentId(block: ChatSubagentBlock): string {
  return block.agentThreadId ?? block.agentId ?? block.id
}

interface Agents {
  order: string[]
  byId: BTree<string, ChatSubagentBlock>
}
interface AgentIndex {
  rows: BTree<number, Agents>
  owners: ItemRows<ChatSubagentBlock>
  active: number
  overview?: AgentOverview
}
interface OverviewRow {
  id: string
  block: ChatSubagentBlock
  first: boolean
}
interface AgentOverview {
  positions: Map<string, number>
  rows: OverviewRow[]
  running: BTree<number, boolean>
  ended: BTree<number, boolean>
  ordered?: ChatSubagentBlock[]
}
const editOverviewRow = createIndexedEditor<OverviewRow>()
const agentRows = new WeakMap<ChatMessage[], AgentIndex>()
interface Projection {
  agents?: Agents
  children: BTree<string, { parent: string; index: number }>
  projectedIds?: ReadonlySet<string>
  changed?: string[]
}
const projections = new WeakMap<ChatProcessingBlock[], Projection>()
const emptyProjection: Projection = { children: EmptyBTree }
const editBlock = createIndexedEditor<ChatProcessingBlock>()
const editChild = createIndexedEditor<ProcessingBlock>()

interface BlockPosition {
  index: number
  parent?: BlockPosition
  agentKey?: string
}
interface BlockLayout {
  positions: AppendablePositions<BlockPosition>
  inputs: object
  thinkingPositions: BTree<number, boolean>
  crossTurnParents?: Map<number, Set<string>>
  parent?: object
  thinking?: object
  images?: object
  allRoots: boolean
  firstTimed: number
  lastTimed: number
  collapseBlockers: number
  visible?: AppendablePositions<number>
  reserved?: Set<string>
}
const layouts = new WeakMap<ChatProcessingBlock[], BlockLayout>()
// A retry can withdraw the open note after any number of text deltas.
// Remember its prefix layout, not a chain of earlier block arrays.
const beforeNote = new WeakMap<ChatProcessingBlock[], BlockLayout>()
const unrenderedBlocks = new WeakMap<ChatProcessingBlock[], Map<string, ChatProcessingBlock>>()

// Several stream events can arrive before React renders. Keep just the latest
// edit per block and the last projected key, never a chain of older frames.
interface TimelineEdits {
  base: object
  blocks: BTree<string, ChatNarrativeBlock>
  tools?: BTree<number, ChatToolBlock>
  appended: number
}
const timelineEdits = new WeakMap<object, TimelineEdits>()

export function takeTimelineEdits(key: object) {
  const edits = timelineEdits.get(key)
  timelineEdits.delete(key)
  return edits
}

function nextTimelineContent(
  previous: object | undefined,
  block: ChatProcessingBlock,
  change?: 'append' | { position: number; length: number }
) {
  if (!previous) return
  const key = {}
  const pending = timelineEdits.get(previous)
  let blocks: BTree<string, ChatNarrativeBlock> = pending?.blocks ?? EmptyBTree
  let tools = pending?.tools
  let appended = pending?.appended ?? 0
  // Appends are read from the latest snapshot, including edits that arrived
  // in the same frame. Only index changes to previously displayed blocks.
  if (change === 'append') appended++
  else if (!change || change.position < change.length - appended) {
    if (block.type === 'text' || block.type === 'plan' || block.type === 'thinking') {
      blocks = blocks.with(block.id, block, true)
    } else if (change && block.type === 'tool') {
      const prior: BTree<number, ChatToolBlock> = tools ?? EmptyBTree
      tools = prior.with(change.position, block, true)
    } else return key
  }
  timelineEdits.set(key, {
    base: pending?.base ?? previous,
    blocks,
    tools,
    appended,
  })
  return key
}

function keepsTimelineOpen(block: ChatProcessingBlock | ProcessingBlock) {
  return !isTerminalBlockStatus(block.status) || (block.type === 'plan' && !!block.content.trim())
}

// Guidance splits a turn into rows. Within a row the executor can send
// either flat blocks or nested history. Index the source and its projected
// children independently since spawn/wait projection can change the order.
function layout(blocks: ChatProcessingBlock[]) {
  const cached = layouts.get(blocks)
  if (cached) return cached
  const positions = new Map<string, BlockPosition>()
  let thinkingPositions: BTree<number, boolean> | undefined
  let allRoots = true
  let firstTimed = -1
  let lastTimed = -1
  let collapseBlockers = 0
  let crossTurnParents: BlockLayout['crossTurnParents']
  let reserved: BlockLayout['reserved']
  function add(
    items: (ChatProcessingBlock | ProcessingBlock)[],
    parent?: BlockPosition,
    root?: number
  ) {
    items.forEach((block, index) => {
      const position: BlockPosition = { index, parent }
      if (block.type === 'subagent') position.agentKey = mobileSubagentId(block)
      if (root !== undefined && blocks[root]!.subtaskId !== block.subtaskId) {
        crossTurnParents ??= new Map()
        const turns = crossTurnParents.get(root) ?? new Set<string>()
        turns.add(block.subtaskId)
        crossTurnParents.set(root, turns)
      }
      if (!parent) {
        if (keepsTimelineOpen(block)) collapseBlockers++
        if (block.type === 'thinking') {
          if (block.content.trim()) (thinkingPositions ??= new BTree()).set(index, true)
        } else {
          if (firstTimed < 0) firstTimed = index
          lastTimed = index
        }
      }
      // A late parent can expose an orphan. A repeated ID can address different
      // blocks in the source and the projected hierarchy.
      const parentId = block.parentToolUseId
      if (parentId) (reserved ??= new Set()).add(parentId)
      const duplicate = positions.has(block.id)
      if (duplicate) (reserved ??= new Set()).add(block.id)
      if ((!parent && (parentId || block.type === 'subagent')) || duplicate) allRoots = false
      if (!parent || !duplicate) positions.set(block.id, position)
      if (block.type === 'subagent' && block.children) add(block.children, position, root ?? index)
    })
  }
  add(blocks)
  const result: BlockLayout = {
    positions: new AppendablePositions(positions),
    inputs: {},
    thinkingPositions: thinkingPositions ?? EmptyBTree,
    crossTurnParents,
    reserved,
    allRoots,
    firstTimed,
    lastTimed,
    collapseBlockers,
  }
  layouts.set(blocks, result)
  unrenderedBlocks.delete(blocks)
  return result
}

export function crossTurnParents(blocks: ChatProcessingBlock[]) {
  return layout(blocks).crossTurnParents
}

export function processingSummary(blocks?: ChatProcessingBlock[]) {
  if (!blocks?.length) return { first: undefined, last: undefined, canCollapse: true }
  const { firstTimed, lastTimed, collapseBlockers } = layout(blocks)
  return { first: blocks[firstTimed], last: blocks[lastTimed], canCollapse: collapseBlockers === 0 }
}

export function blockPosition(blocks: ChatProcessingBlock[], id: string) {
  return layout(blocks).positions.get(id)
}

// A missing ID is distinct from a repeated or not-yet-indexed root (-1).
export function indexedRootPosition(blocks: ChatProcessingBlock[], id: string) {
  const ready = layouts.get(blocks)
  if (!ready) return topLevelBlock(blocks, id) ? -1 : undefined
  const slot = ready.positions.get(id)
  if (!slot || slot.parent) return
  return ready.reserved?.has(id) ? -1 : slot.index
}

export function dropLastProcessBlock(blocks: ChatProcessingBlock[]) {
  const next = editBlock.dropLast(blocks)
  const prefix = beforeNote.get(blocks)
  if (!prefix) return next
  layouts.set(next, prefix)
  const projection = projections.get(blocks)
  if (projection) projections.set(next, projection)
  const visible = roots.get(blocks)
  if (visible === blocks) roots.set(next, next)
  else if (visible && prefix.visible) roots.set(next, editBlock.dropLast(visible))
  return next
}

// Recovery only matches top-level items. Before the first render, avoid
// building a full layout (including every agent's children) for one lookup.
export function topLevelBlock(blocks: ChatProcessingBlock[], id: string) {
  const ready = layouts.get(blocks)
  if (ready) {
    const at = ready.positions.get(id)
    return at && !at.parent ? blocks[at.index] : undefined
  }
  let byId = unrenderedBlocks.get(blocks)
  if (!byId) {
    byId = new Map()
    for (const block of blocks) byId.set(block.id, block)
    unrenderedBlocks.set(blocks, byId)
  }
  return byId.get(id)
}

// The parent hides reasoning. Neither timeline renders raw command output.
export function presentationKey(
  blocks: ChatProcessingBlock[],
  view: 'tools' | 'parent' | 'thinking' | 'images'
) {
  const index = layout(blocks)
  return view === 'tools' ? index.positions : (index[view] ??= {})
}

export function sameBlockLayout(
  before?: ChatProcessingBlock[],
  after?: ChatProcessingBlock[],
  key: 'positions' | 'inputs' = 'positions'
) {
  return (
    before &&
    after &&
    layouts.has(before) &&
    layouts.get(before)?.[key] === layouts.get(after)?.[key]
  )
}

function independentBlock(
  source: ChatProcessingBlock[],
  block: ChatToolBlock | ChatNarrativeBlock
): block is ChatToolBlock | (ChatNarrativeBlock & { type: 'text' | 'thinking' }) {
  return (
    !layout(source).reserved?.has(block.id) &&
    !projections.get(source)?.projectedIds?.has(block.id) &&
    (block.type === 'text' ||
      block.type === 'thinking' ||
      (block.type === 'tool' &&
        !isRequestUserInputBlock(block) &&
        projectWorkbenchSubagentActivity([block])[0] === block))
  )
}

// Extend the raw order for every new step. An unambiguous child only changes
// its own parent chain, never the root timeline or its reasoning preview.
export function appendStreamBlock(
  source: ChatProcessingBlock[],
  block: ChatToolBlock | ChatNarrativeBlock
) {
  const index = layout(source)
  if (index.positions.get(block.id) || !independentBlock(source, block)) return
  const position = source.length
  const next = editBlock(source, position, block)
  const timed = block.type !== 'thinking'
  const appended = {
    ...index,
    positions: index.positions.append(block.id, { index: position }),
    firstTimed: timed && index.firstTimed < 0 ? position : index.firstTimed,
    lastTimed: timed ? position : index.lastTimed,
    collapseBlockers: index.collapseBlockers + Number(keepsTimelineOpen(block)),
  }
  if (block.parentToolUseId) {
    const key = index.positions.get(block.parentToolUseId)?.agentKey
    if (!key) return
    retainChildProjection(source, next, block.id, block, key)
    if (!projections.has(next)) return
    const visible = roots.get(source)
    if (visible) roots.set(next, visible)
    layouts.set(next, appended)
    return next
  }
  const visible = roots.get(source)
  if (block.type === 'text') beforeNote.set(next, index)
  layouts.set(next, {
    ...appended,
    visible: visible && index.visible?.append(block.id, visible.length),
    thinkingPositions:
      block.type === 'thinking'
        ? updatePreviewPosition(index.thinkingPositions, position, block.content)
        : index.thinkingPositions,
    parent: nextTimelineContent(index.parent, block, 'append'),
    thinking: nextTimelineContent(index.thinking, block, 'append'),
    images: nextTimelineContent(index.images, block, 'append'),
  })
  if (visible)
    roots.set(next, visible === source ? next : editBlock(visible, visible.length, block))
  const projection = position ? projections.get(source) : emptyProjection
  if (projection) projections.set(next, projection)
  return next
}

// Images can receive a replacement or explicit removal after completion.
export function tracksToolUpdates(block: ChatToolBlock) {
  return isActiveStatus(block.status) || block.toolName === 'image_generation'
}

function canEditTool(source: ChatProcessingBlock[], prior: ChatToolBlock) {
  return (
    !prior.parentToolUseId &&
    tracksToolUpdates(prior) &&
    independentBlock(source, prior) &&
    normalizeToolName(prior.toolName) !== 'contextcompaction'
  )
}

// The executor can send the final tool snapshot and its updates together.
// Keep the PC merge order and only publish the final version of an existing root.
export function settleRootTool(
  source: ChatProcessingBlock[],
  id: string,
  updates: BlockUpdates,
  snapshot?: ChatToolBlock
) {
  const position = blockPosition(source, id)
  if (!position || position.parent || updates.parentToolUseId !== undefined) return
  const prior = source[position.index]!
  if (
    prior.type !== 'tool' ||
    !canEditTool(source, prior) ||
    (snapshot &&
      (snapshot.id !== id ||
        snapshot.toolName !== prior.toolName ||
        snapshot.parentToolUseId !== prior.parentToolUseId ||
        !isTerminalBlockStatus(snapshot.status) ||
        isRequestUserInputBlock(snapshot)))
  )
    return
  const merged = snapshot ? mergeToolSnapshot(prior, snapshot) : prior
  if (merged.type !== 'tool') return
  const base =
    snapshot && isActiveStatus(prior.status) ? preserveProcessingBlockTiming(prior, merged) : merged
  if (base.type !== 'tool') return
  const block = mergeToolSnapshot(base, applyMobileBlockUpdate(base, updates))
  if (
    block.type !== 'tool' ||
    !isTerminalBlockStatus(block.status) ||
    isRequestUserInputBlock(block)
  )
    return
  const next = editBlock(source, position.index, block)
  retainLayout(source, next, position.index, 'tool')
  const projection = projections.get(source)
  if (projection) projections.set(next, projection)
  return next
}

// Narrative edits and agent status updates leave the row's tool inputs intact.
// A nested copy may establish ownership even if this flat block has no parent ID.
export function replaceBlockContents(
  source: ChatProcessingBlock[],
  index: number,
  block: ChatProcessingBlock
) {
  const next = editBlock(source, index, block)
  const prior = source[index]!
  if (prior.parentToolUseId !== block.parentToolUseId) return next
  if (block.type === 'tool') {
    if (
      prior.type !== 'tool' ||
      prior.id !== block.id ||
      prior.toolName !== block.toolName ||
      isRequestUserInputBlock(prior) ||
      isRequestUserInputBlock(block)
    )
      return next
    const projection = block.parentToolUseId ? projectAgents(source) : projections.get(source)
    if (projection?.children.has(block.id)) {
      retainLayout(source, next, index)
      retainChildProjection(source, next, block.id, block)
      return next
    }
    // A selected agent's commands are roots in its own timeline. Publish
    // status changes there while keeping partial output off the screen.
    const outputOnly =
      !block.parentToolUseId &&
      isActiveStatus(block.status) &&
      prior.status === block.status &&
      prior.toolInput === block.toolInput &&
      prior.renderPayload === block.renderPayload &&
      prior.completedAt === block.completedAt &&
      prior.durationMs === block.durationMs
    if (
      outputOnly
        ? projectWorkbenchSubagentActivity([prior])[0] !== prior
        : !canEditTool(source, prior)
    )
      return next
    retainLayout(source, next, index, outputOnly ? 'output' : 'tool')
    if (projection) projections.set(next, projection)
    return next
  }
  if (block.type === 'subagent') {
    if (
      prior.type !== 'subagent' ||
      prior.id !== block.id ||
      mobileSubagentId(prior) !== mobileSubagentId(block) ||
      prior.children !== block.children
    )
      return next
    retainLayout(source, next, index)
    retainChildProjection(source, next, block.id, block)
    return next
  }
  if (block.type !== 'text' && block.type !== 'thinking' && block.type !== 'plan') return next
  retainLayout(source, next, index)
  const projection = projections.get(source)
  if (projection?.children.has(block.id))
    retainChildProjection(source, next, block.id, { ...block, type: block.type })
  else if (projection) projections.set(next, projection)
  return next
}

function projectAgents(source: ChatProcessingBlock[] | undefined): Projection {
  if (!source?.length) return emptyProjection
  const cached = projections.get(source)
  if (cached) return cached
  layout(source)
  let hasNested = false
  const blocks = source.flatMap<WorkbenchProcessingBlock<unknown>>(block => {
    if (block.type === 'thinking' || block.type === 'text' || block.type === 'plan')
      return [{ ...block, type: block.type }]
    if (block.type === 'subagent' && block.children?.length) hasNested = true
    if (block.type === 'tool' || block.type === 'file_changes' || block.type === 'subagent')
      return [block]
    return []
  })
  // Match the desktop turn projection. Merge nested history with later live
  // copies before spawn/wait projection can move the parent past its children.
  const projected = projectWorkbenchSubagentActivity(
    hasNested ? nestWorkbenchProcessingBlocks(blocks) : blocks
  )
  if (!projected.some(block => block.type === 'subagent')) {
    projections.set(source, emptyProjection)
    return emptyProjection
  }
  const agents: Agents = { order: [], byId: new BTree() }
  const children = new BTree<string, { parent: string; index: number }>()
  let projectedIds: Set<string> | undefined
  const collect = (items: WorkbenchProcessingBlock<unknown>[], parent?: string) => {
    items.forEach((child, index) => {
      if (parent !== undefined) children.set(child.id, { parent, index })
      if (child.type !== 'subagent') return
      if (child.anchorBlockId) (projectedIds ??= new Set()).add(child.id)
      // Projected children preserve their runtime file-change contract.
      const agent = child as ChatSubagentBlock
      const id = mobileSubagentId(agent)
      if (!agents.byId.has(id)) agents.order.push(id)
      agents.byId.set(id, agent)
      if (child.children) collect(child.children, id)
    })
  }
  // A projected spawn can be the first owner for a flat child.
  collect(
    hasNested && !projected.some(block => block.parentToolUseId)
      ? projected
      : nestWorkbenchProcessingBlocks(projected)
  )
  const projection = agents.order.length ? { agents, children, projectedIds } : emptyProjection
  projections.set(source, projection)
  return projection
}

export function nativeAgentForRow(row: ChatMessage, agent: ChatSubagentBlock) {
  if (!agent.agentThreadId || row.runtimeStatus === 'cancelled') return
  const observed = projectAgents(row.blocks).agents?.byId.get(agent.agentThreadId)
  return observed && sameNativeSubagent(observed, agent) ? observed : undefined
}

export function childBlockIds(blocks: ChatProcessingBlock[] | undefined) {
  return projectAgents(blocks).children.keys()
}

export function hasChildBlock(blocks: ChatProcessingBlock[] | undefined, id: string) {
  return projectAgents(blocks).children.has(id)
}

// The parent timeline and the agent timeline use the same ownership rules.
// Keep an index only if the parent actually excludes any blocks.
const roots = new WeakMap<ChatProcessingBlock[], ChatProcessingBlock[]>()
export function rootProcessingBlocks(blocks: ChatProcessingBlock[] | undefined) {
  if (!blocks?.length) return blocks
  const cached = roots.get(blocks)
  if (cached) return cached
  const index = layout(blocks)
  const { positions, allRoots } = index
  if (allRoots) return blocks
  const { children } = projectAgents(blocks)
  const isRoot = (block: ChatProcessingBlock) => {
    if (block.type === 'subagent' || children.has(block.id)) return false
    if (!block.parentToolUseId) return true
    const parent = positions.get(block.parentToolUseId)
    return parent && !parent.parent && blocks[parent.index]?.type !== 'subagent'
  }
  const visible = blocks.filter((block, position) => {
    if (isRoot(block)) return true
    if (block.type === 'thinking')
      index.thinkingPositions = index.thinkingPositions.without(position)
    return false
  })
  if (visible.length === blocks.length) {
    roots.set(blocks, blocks)
    return blocks
  }
  index.visible = new AppendablePositions(
    new Map(visible.map((block, position) => [block.id, position]))
  )
  roots.set(blocks, visible)
  return visible
}

export function thinkingAfterBlock(
  message: ChatMessage,
  blocks: ChatProcessingBlock[],
  block: ChatProcessingBlock,
  created = false
) {
  const thinking = block.type === 'thinking' || (created && block.type === 'tool')
  if (!thinking && block.type !== 'text' && block.type !== 'plan')
    return message.streamingThinkingContent
  // The detail may be open before the parent row has ever been rendered.
  if (
    projections.get(blocks)?.children.has(block.id) &&
    (created || sameBlockLayout(message.blocks, blocks))
  )
    return message.streamingThinkingContent
  const root = rootProcessingBlocks(blocks)!
  // An unchanged child cannot clear the parent's preview or revive old reasoning.
  if (
    root !== blocks &&
    layout(blocks).visible?.get(block.id) === undefined &&
    (created || sameBlockLayout(message.blocks, blocks))
  )
    return message.streamingThinkingContent
  if (!thinking) return undefined
  const last = layout(blocks).thinkingPositions.maxKey()
  const item = last === undefined ? undefined : blocks[last]
  return item?.type === 'thinking' ? item.content : undefined
}

function updatePreviewPosition(positions: BTree<number, boolean>, index: number, content: string) {
  const present = Boolean(content.trim())
  if (present === positions.has(index)) return positions
  return present ? positions.with(index, true) : positions.without(index)
}

function retainLayout(
  previous: ChatProcessingBlock[],
  next: ChatProcessingBlock[],
  changed: number,
  toolEdit?: 'output' | 'tool'
) {
  const index = layout(previous)
  const block = next[changed]!
  const prior = previous[changed]!
  const delta = Number(keepsTimelineOpen(block)) - Number(keepsTimelineOpen(prior))
  const visible = roots.get(previous)
  const length = visible?.length ?? next.length
  const position = index.visible?.get(block.id)
  const visibleChanged =
    toolEdit !== 'output' && block.type !== 'subagent' && (!index.visible || position !== undefined)
  function revise(base: BlockLayout, length: number) {
    const collapseBlockers = base.collapseBlockers + delta
    if (!visibleChanged) return delta ? { ...base, collapseBlockers } : base
    const edit =
      toolEdit === 'tool' || block.type === 'text' || block.type === 'thinking'
        ? { position: position ?? changed, length }
        : undefined
    const imageChanged =
      toolEdit === 'tool' &&
      block.type === 'tool' &&
      block.toolName === 'image_generation' &&
      prior.type === 'tool' &&
      prior.renderPayload !== block.renderPayload
    return {
      ...base,
      collapseBlockers,
      thinkingPositions:
        block.type === 'thinking'
          ? updatePreviewPosition(base.thinkingPositions, changed, block.content)
          : base.thinkingPositions,
      parent:
        block.type === 'thinking' ? base.parent : nextTimelineContent(base.parent, block, edit),
      thinking: nextTimelineContent(base.thinking, block, edit),
      images: imageChanged ? nextTimelineContent(base.images, block, edit) : base.images,
    }
  }
  layouts.set(next, revise(index, length))
  // The same parallel command is visible with or without the trailing note.
  const prefix = beforeNote.get(previous)
  if (prefix)
    beforeNote.set(next, changed === next.length - 1 ? prefix : revise(prefix, length - 1))
  if (!visible) return
  if (visible === previous) roots.set(next, next)
  else roots.set(next, position === undefined ? visible : editBlock(visible, position, block))
}

interface SubagentDetail {
  message: ChatMessage
  nested: ChatSubagentBlock[]
  nestedPositions: Map<number, number>
  textPositions: number[]
}
const details = new WeakMap<ChatSubagentBlock, SubagentDetail>()
const editAgent = createIndexedEditor<ChatSubagentBlock>()

// Only the selected agent becomes a root. Preserve deeper ownership.
function detailBlock(parent: ChatSubagentBlock, child: ProcessingBlock) {
  return {
    ...child,
    parentToolUseId: child.parentToolUseId === parent.id ? undefined : child.parentToolUseId,
  }
}

export function mobileSubagentDetail(
  block: ChatSubagentBlock,
  normalize: (message: RuntimeTranscriptMessage) => ChatMessage
) {
  const cached = details.get(block)
  if (cached) return cached
  const nested: ChatSubagentBlock[] = []
  const nestedPositions = new Map<number, number>()
  const textPositions: number[] = []
  const blocks = block.children?.map((child, index) => {
    if (child.type === 'subagent') {
      nestedPositions.set(index, nested.length)
      nested.push(child)
    }
    if (child.type === 'text') textPositions.push(index)
    return detailBlock(block, child)
  })
  const message = normalize({
    id: block.id,
    subtaskId: block.subtaskId,
    role: 'assistant',
    content: '',
    blocks,
    status: mobileSubagentActive(block) ? 'streaming' : 'completed',
    createdAt: block.createdAt,
  })
  const detail = { message, nested, nestedPositions, textPositions }
  details.set(block, detail)
  return detail
}

// Only opened details have a normalized transcript. Keep their immutable
// child order across both first notifications and subsequent deltas.
function retainDetail(previous: ChatSubagentBlock, next: ChatSubagentBlock, index: number) {
  const detail = details.get(previous)
  const source = detail?.message.blocks
  const child = next.children?.[index]
  if (!detail || !source || !child || child.type === 'file_changes') return
  const item = detailBlock(next, child)
  if (index === source.length && next.children?.length === index + 1) {
    const normalized = normalizeBlock(next.subtaskId, item, next.createdAt + index)
    if (!normalized || normalized.type === 'subagent' || normalized.type === 'file_changes') return
    const blocks = appendStreamBlock(source, normalized)
    if (blocks)
      details.set(next, {
        ...detail,
        textPositions:
          child.type === 'text'
            ? appendHistory(detail.textPositions, [index])
            : detail.textPositions,
        message: { ...detail.message, blocks },
      })
    return
  }
  if (source.length !== next.children?.length || source[index]?.id !== child.id) return
  let nested = detail.nested
  let blocks: ChatProcessingBlock[]
  if (item.type === 'subagent') {
    const position = detail.nestedPositions.get(index)
    if (position === undefined || child.type !== 'subagent') return
    nested = editAgent(nested, position, child)
    blocks = editBlock(source, index, item)
    retainLayout(source, blocks, index)
  } else {
    const normalized = normalizeBlock(next.subtaskId, item, next.createdAt + index)
    if (!normalized) return
    blocks = replaceBlockContents(source, index, normalized)
    if (!sameBlockLayout(source, blocks)) return
  }
  details.set(next, { ...detail, nested, message: { ...detail.message, blocks } })
}

// Desktop's preview only needs the last nonblank text. Keep its candidates
// for displayed rows so a delta never has to reverse the entire child list.
const previewTexts = new WeakMap<ProcessingBlock[], BTree<number, boolean>>()
export function mobileSubagentPreviewSource(block: ChatSubagentBlock) {
  const children = block.children
  if (!children || children.length < 2 || block.output?.trim() || block.summary?.trim())
    return block
  let texts = previewTexts.get(children)
  if (!texts) {
    texts = new BTree<number, boolean>()
    for (const [index, child] of children.entries()) {
      if (child.type === 'text' && child.content.trim()) texts.set(index, true)
    }
    previewTexts.set(children, texts)
  }
  const last = texts.maxKey()
  return { ...block, children: last === undefined ? undefined : [children[last]!] }
}

function editProjectedChild(children: ProcessingBlock[], index: number, child: ProcessingBlock) {
  const next = editChild(children, index, child)
  let texts = previewTexts.get(children)
  if (texts) {
    if (child.type === 'text') texts = updatePreviewPosition(texts, index, child.content)
    previewTexts.set(next, texts)
  }
  return next
}

// Only the parent chain changes on a child delta or a new leaf in a known
// agent. Reparenting and spawn/wait reconciliation stay with the shared projector.
function retainChildProjection(
  previous: ChatProcessingBlock[],
  next: ChatProcessingBlock[],
  id: string,
  updated: ProcessingBlock,
  appendTo?: string
) {
  const projection = projections.get(previous)
  if (!projection?.agents) return
  const { agents } = projection
  let children = projection.children
  const byId = agents.byId.clone()
  const changed: string[] = []
  let child = updated
  if (child.type === 'subagent') {
    const key = mobileSubagentId(child)
    const prior = byId.get(key)
    if (prior?.id !== id) return
    // A spawn projection owns its anchor, label and prompt. Only apply the
    // mutable fields from the native block, keeping its projected children.
    if (prior.anchorBlockId && !child.agentStatus) return
    const { status, agentStatus, completedAt, durationMs, output, summary } = child
    child = { ...prior, status, agentStatus, completedAt, durationMs, output, summary }
    const detail = details.get(prior)
    if (detail) {
      const status = mobileSubagentActive(child) ? 'streaming' : 'completed'
      details.set(child, { ...detail, message: { ...detail.message, status } })
    }
    byId.set(key, child)
    changed.push(key)
  }
  if (appendTo) {
    const parent = byId.get(appendTo)
    if (!parent || parent.id !== child.parentToolUseId || children.has(id)) return
    children = children.with(id, { parent: appendTo, index: parent.children?.length ?? 0 })
  }
  let position = children.get(id)
  if (!position && !changed.length) return
  while (position) {
    if (changed.length >= agents.order.length) return
    const key = position.parent
    const parent = byId.get(key)
    if (!parent) return
    const siblings = parent.children ?? []
    if ((!appendTo || changed.length) && siblings[position.index]?.id !== child.id) return
    child = { ...parent, children: editProjectedChild(siblings, position.index, child) }
    retainDetail(parent, child, position.index)
    byId.set(key, child)
    changed.push(key)
    position = children.get(parent.id)
  }
  projections.set(next, { ...projection, agents: { order: agents.order, byId }, children, changed })
}

// Reconnect pages carry nested children, while a later event may contain only
// a block ID. Patch the raw path too, so a future full projection sees the edit.
export function updateNestedChild(
  message: ChatMessage,
  id: string,
  updates: Parameters<typeof mergeProcessingBlockUpdate>[1]
) {
  const source = message.blocks
  if (!source) return message
  let position = blockPosition(source, id)
  if (!position?.parent) return message
  const path: number[] = []
  while (position.parent) {
    path.push(position.index)
    position = position.parent
  }
  const parent = source[position.index]
  if (parent?.type !== 'subagent') return message
  let updated: ProcessingBlock | undefined
  function patch(agent: ChatSubagentBlock, depth: number): ChatSubagentBlock {
    const children = agent.children
    const index = path[depth]!
    const child = children?.[index]
    if (!children || !child) return agent
    let next: ProcessingBlock
    if (depth > 0) {
      if (child.type !== 'subagent') return agent
      next = patch(child, depth - 1)
    } else {
      if (updates.status && isTerminalBlockStatus(child.status) && isActiveStatus(updates.status))
        return agent
      next = updated = mergeProcessingBlockUpdate(child, updates)
    }
    return next === child ? agent : { ...agent, children: editChild(children, index, next) }
  }
  const changed = patch(parent, path.length - 1)
  if (!updated) return message
  const blocks = editBlock(source, position.index, changed)
  if (updates.parentToolUseId === undefined) {
    retainLayout(source, blocks, position.index)
    retainChildProjection(source, blocks, id, updated)
  }
  return { ...message, blocks }
}

function updateRow(summary: AgentIndex, index: number, agents?: Agents, changed?: string[]) {
  const ids =
    changed ?? new Set([...(summary.rows.get(index)?.order ?? []), ...(agents?.order ?? [])])
  for (const id of ids) {
    const before = summary.owners.latest(id)
    summary.owners.set(id, index, agents?.byId.get(id))
    const after = summary.owners.latest(id)
    if (before && mobileSubagentActive(before)) summary.active--
    if (after && mobileSubagentActive(after)) summary.active++
    if (summary.overview && after && before !== after)
      summary.overview = editOverview(summary.overview, id, after)
  }
  if (agents) summary.rows.set(index, agents)
  else summary.rows.delete(index)
}

// Reuse the projection across text deltas. Tool updates can create or remove
// projected children, so refresh the changed row using the shared PC rules.
export function retainSubagentRows(previous: ChatMessage[], next: ChatMessage[], index: number) {
  const summary = agentRows.get(previous)
  if (!summary) return
  const sameBlocks = previous[index]!.blocks === next[index]!.blocks
  const projection = sameBlocks ? undefined : projectAgents(next[index]!.blocks)
  const agents = projection?.agents
  if (sameBlocks || agents === summary.rows.get(index)) {
    agentRows.set(next, summary)
    return
  }
  const updated = {
    rows: summary.rows.clone(),
    owners: summary.owners.clone(),
    active: summary.active,
    overview: projection?.changed ? summary.overview : undefined,
  }
  updateRow(updated, index, agents, projection?.changed)
  agentRows.set(next, updated)
}

// Both pages are flat and disjoint. A wait can affect a spawn on the other
// page, so only reuse the empty projection when neither side has an agent.
export function retainFlatSubagentRows(
  previous: ChatMessage[],
  next: ChatMessage[],
  prefix: ChatProcessingBlock[]
) {
  const before = previous[0]?.blocks
  const blocks = next[0]?.blocks
  if (!blocks || (before?.length && projections.get(before) !== emptyProjection)) return
  if (projectAgents(prefix) !== emptyProjection) return
  projections.set(blocks, emptyProjection)
  retainSubagentRows(previous, next, 0)
}

export function mobileSubagentSummary(messages: ChatMessage[]) {
  const cached = agentRows.get(messages)
  if (cached) return cached
  const summary: AgentIndex = { rows: new BTree(), owners: new ItemRows(), active: 0 }
  for (const [index, message] of messages.entries()) {
    const agents = projectAgents(message.blocks).agents
    if (agents) updateRow(summary, index, agents)
  }
  agentRows.set(messages, summary)
  return summary
}

// Desktop keeps the first position and the latest owner of each thread.
// Both groups use that order, so moving between them never shifts other slots.
export function mobileSubagentOverview(summary: AgentIndex) {
  if (summary.overview) return summary.overview
  const positions = new Map<string, number>()
  const rows: OverviewRow[] = []
  const running = new BTree<number, boolean>()
  const ended = new BTree<number, boolean>()
  for (const agents of summary.rows.values()) {
    for (const id of agents.order) {
      if (positions.has(id)) continue
      const block = summary.owners.latest(id)!
      const group = mobileSubagentActive(block) ? running : ended
      positions.set(id, rows.length)
      group.set(rows.length, true)
      rows.push({ id, block, first: group.size === 1 })
    }
  }
  summary.overview = { positions, rows, running, ended }
  return summary.overview
}

function editOverview(previous: AgentOverview, id: string, block: ChatSubagentBlock) {
  const index = previous.positions.get(id)!
  const next = { ...previous }
  if (previous.ordered) next.ordered = editAgent(previous.ordered, index, block)
  const group = mobileSubagentActive(block) ? 'running' : 'ended'
  if (!previous[group].has(index)) {
    const other = group === 'running' ? 'ended' : 'running'
    next[other] = previous[other].without(index)
    next[group] = previous[group].with(index, true)
    // Only the old and new leading rows may need a different separator.
    for (const first of [previous[group].minKey(), next[other].minKey()]) {
      if (first === undefined) continue
      const row = previous.rows[first]!
      const leading = first === next[group].minKey() || first === next[other].minKey()
      if (row.first !== leading)
        next.rows = editOverviewRow(next.rows, first, { ...row, first: leading })
    }
  }
  next.rows = editOverviewRow(next.rows, index, {
    id,
    block,
    first: index === next[group].minKey(),
  })
  return next
}

export function collectMobileSubagents(messages: ChatMessage[]): ChatSubagentBlock[] {
  const overview = mobileSubagentOverview(mobileSubagentSummary(messages))
  return (overview.ordered ??= overview.rows.map(row => row.block))
}

export function mobileSubagentActive(block: ChatSubagentBlock): boolean {
  return block.status !== 'done' && block.status !== 'error'
}
