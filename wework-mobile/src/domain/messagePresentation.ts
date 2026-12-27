import BTree from 'sorted-btree'
import { isRequestUserInputBlock } from '../../../packages/chat-core/src/runtime-user-input'
import {
  getAssistantContentPresentation,
  isCancelledAssistantMessage,
  projectRuntimeAssistantDisplay,
} from '../../../packages/chat-core/src/runtime-turn-projection'
import { commandExecutionPayload } from '../../../packages/chat-core/src/command-execution'
import { finalizeBlocks, isActiveStatus } from './mobileProcessingBlocks'
import {
  blockPosition,
  presentationKey,
  processingSummary,
  rootProcessingBlocks,
  takeTimelineEdits,
} from './mobileSubagents'
import {
  AppendablePositions,
  createIndexedEditor,
  initializeToolRows,
  editToolRows,
  toolRowIndex,
} from './transcriptRows'
import {
  appendHistory,
  prependHistory,
} from '../../../packages/chat-core/src/runtime-history-pages'
import { displayOrder, retainProcessingEdits } from './mobileDisplayItems'
import {
  getToolActivityKind as getDesktopToolActivityKind,
  isWebSearchToolName,
  toolActivitySummary,
  type ToolActivityKind as DesktopToolActivityKind,
} from '../../../packages/collaboration/src/conversation/blocks/toolBlockActivity'
import {
  getInputField,
  isCommandToolName,
  isContextCompactionToolName,
  isNodeReplToolName,
  isGuidanceToolName,
  isPatchApplyToolName,
} from '../../../packages/collaboration/src/conversation/blocks/toolBlockKinds'
import { fileChangesSourceKey, mergeFileChangesSummaries } from './mobileFileChanges'
import type { GeneratedImageArtifact } from '../../../packages/chat-core/src/generated-images'
import { collectToolImages } from '../../../packages/collaboration/src/conversation/assistantImageGallery'
export type { GeneratedImageArtifact } from '../../../packages/chat-core/src/generated-images'
import type {
  ChatFileChangeItem,
  ChatFileChangesBlock,
  ChatMessage,
  ChatNarrativeBlock,
  ChatProcessingBlock,
  ChatToolBlock,
} from '@/types/runtime'

export type ToolActivityKind = DesktopToolActivityKind | 'web'

export type MessageDisplayRow =
  | { type: 'narrative'; id: string; block: ChatNarrativeBlock }
  | { type: 'tool'; id: string; block: ChatToolBlock; kind: ToolActivityKind; background?: boolean }
  | { type: 'file-changes'; id: string; block: ChatFileChangesBlock }
  | {
      type: 'tool-group'
      id: string
      blocks: ChatToolBlock[]
      kind: ToolActivityKind
      label: string
      failed: boolean
    }

export interface MessageDisplaySegment {
  id: string
  anchor: string
  kind: 'tool' | 'narrative'
  rows: MessageDisplayRow[]
}

export interface ProcessingActivityStats {
  backgroundCommands?: number
  command: number
  file: number
  search: number
  edit: number
  other: number
}

const HIDDEN_TOOLS = new Set(['write_stdin', 'functions.write_stdin'])
type ToolGroup = Extract<MessageDisplayRow, { type: 'tool-group' }>
const toolSummaries = new WeakMap<
  ToolGroup,
  {
    key: string
    summary: ReturnType<typeof toolActivitySummary>
    kinds: Set<ToolActivityKind>
  }
>()
const editTool = createIndexedEditor<ChatToolBlock>()

function completedGroup(
  added: ChatToolBlock[],
  previous?: ToolGroup,
  following?: ToolGroup
): ToolGroup {
  const prior = previous && toolSummaries.get(previous)
  const later = following && toolSummaries.get(following)
  const summary = toolActivitySummary(added, prior?.summary, later?.summary)
  const kinds = new Set(prior?.kinds)
  if (later) for (const kind of later.kinds) kinds.add(kind)
  for (const block of added) {
    const kind = getToolActivityKind(block)
    if (kind !== 'tool') kinds.add(kind)
  }
  let blocks = previous
    ? added.reduce((rows, tool) => editTool(rows, rows.length, tool), previous.blocks)
    : added
  // Keep the larger page as the base so nested smaller pages shrink geometrically.
  if (following)
    blocks =
      blocks.length < following.blocks.length
        ? prependHistory(blocks, following.blocks, 0)
        : appendHistory(blocks, following.blocks)
  const group: ToolGroup = {
    type: 'tool-group',
    id: previous?.id ?? `tool-group-${added[0]!.id}`,
    blocks,
    kind: kinds.size === 1 ? kinds.values().next().value! : 'tool',
    label: summary.label,
    failed: previous?.failed || following?.failed || added.some(block => block.status === 'error'),
  }
  toolSummaries.set(group, { summary, kinds, key: prior?.key ?? toolActivityGroupKey(added[0]!) })
  return group
}

export function buildMessageDisplayRows(
  blocks: ChatProcessingBlock[] | undefined,
  finalContent: string,
  options: {
    groupCompletedTools?: boolean
    hasFileChanges?: boolean
    showThinkingBlocks?: boolean
    turnEnded?: boolean
    onNarrative?: (blockIndex: number, rowIndex: number) => void
    slots?: number[]
  } = {}
): MessageDisplayRow[] {
  const source = blocks ?? []
  const groupCompletedTools = options.groupCompletedTools ?? true
  const rows: MessageDisplayRow[] = []
  const hasFileChanges =
    options.hasFileChanges ?? source.some(block => block.type === 'file_changes')
  let completedTools: ChatToolBlock[] = []
  let completedGroupKey: string | null = null
  let consecutiveFileChanges: ChatFileChangesBlock[] = []
  let groupStart = 0

  const flushCompletedTools = () => {
    if (!completedTools.length) return
    options.slots?.push(groupStart)
    rows.push(completedGroup(completedTools))
    completedTools = []
    completedGroupKey = null
  }

  const flushFileChanges = () => {
    if (!consecutiveFileChanges.length) return
    options.slots?.push(groupStart)
    const block = mergeFileChangesBlocks(consecutiveFileChanges)
    rows.push({ type: 'file-changes', id: block.id, block })
    consecutiveFileChanges = []
  }

  for (const [index, block] of source.entries()) {
    if (block.type === 'subagent') continue
    if (block.type === 'thinking' && !options.showThinkingBlocks) continue
    if (block.type === 'tool' && isHiddenTool(block)) continue
    if (hasFileChanges && block.type === 'tool' && isCompletedPatchTool(block)) continue

    if (block.type === 'file_changes') {
      if (
        fileChangesSourceKey(consecutiveFileChanges.at(-1)?.fileChanges) !==
        fileChangesSourceKey(block.fileChanges)
      )
        flushFileChanges()
      flushCompletedTools()
      if (!consecutiveFileChanges.length) groupStart = index
      consecutiveFileChanges.push(block)
      continue
    }

    if (block.type === 'tool') {
      flushFileChanges()
      const completed = block.status === 'done' || block.status === 'error'
      if (!groupCompletedTools || !completed || isStandaloneTool(block)) {
        flushCompletedTools()
        const background =
          options.turnEnded &&
          !completed &&
          !block.parentToolUseId &&
          commandExecutionPayload(block)?.status === 'inProgress'
        options.slots?.push(index)
        rows.push({
          type: 'tool',
          id: block.id,
          block,
          kind: getToolActivityKind(block),
          ...(background && { background }),
        })
        continue
      }

      const groupKey = toolActivityGroupKey(block)
      if (completedGroupKey && completedGroupKey !== groupKey) flushCompletedTools()
      completedGroupKey = groupKey
      if (!completedTools.length) groupStart = index
      completedTools.push(block)
      continue
    }

    flushCompletedTools()
    flushFileChanges()
    if (block.type === 'text' && block.content.trim() === finalContent.trim()) continue
    if (block.content.trim()) {
      options.onNarrative?.(index, rows.length)
      rows.push({ type: 'narrative', id: block.id, block })
    }
  }

  flushCompletedTools()
  flushFileChanges()
  return rows
}

const emptyBlocks: ChatProcessingBlock[] = []
interface VisibleTimeline {
  cancelled: boolean
  texts: BTree<string, number>
  duplicate?: string
  blocks: ChatProcessingBlock[]
  positions: AppendablePositions<number>
}
const visibleTimelines = new WeakMap<object, VisibleTimeline>()
const editBlock = createIndexedEditor<ChatProcessingBlock>()

// Live output belongs to the immutable transcript. The timeline presents
// the command input and status, so never cache a partial output here.
function visibleBlock(block: ChatToolBlock): ChatToolBlock
function visibleBlock(block: ChatProcessingBlock): ChatProcessingBlock
function visibleBlock(block: ChatProcessingBlock) {
  if (block.type !== 'tool' || !isActiveStatus(block.status) || block.toolOutput === undefined)
    return block
  const { toolOutput: _output, ...visible } = block
  return visible
}

// Empty prose or an exact copy of the final reply can change segment boundaries.
// Otherwise only the edited narrative rows and their owning segments change.
function editTimeline(
  previous: VisibleTimeline,
  edits: (ChatNarrativeBlock | ChatToolBlock)[],
  content: string
) {
  const texts = previous.texts.clone()
  let blocks = previous.blocks
  for (const block of edits) {
    const index = previous.positions.get(block.id)
    if (index === undefined) return
    if (block.type === 'tool') {
      if (blocks[index]?.type !== 'tool') return
      blocks = editProcessingBlock(blocks, index, block)
      continue
    }
    const text = block.content.trim()
    if (!text || (block.type === 'text' && text === content)) return
    const before = blocks[index]!
    if (before.type !== block.type || !before.content.trim()) return
    if (block.type === 'text') {
      const old = before.content.trim()
      const count = texts.get(old)!
      if (count === 1) texts.delete(old)
      else texts.set(old, count - 1)
      texts.set(text, (texts.get(text) ?? 0) + 1)
    }
    blocks = editProcessingBlock(blocks, index, block)
  }
  return { ...previous, blocks, texts }
}

// Prose affects tool visibility only when it exactly repeats a text block.
function timelineBlocks(message: ChatMessage, thinking: boolean) {
  if (!message.blocks?.length) return emptyBlocks
  const root = rootProcessingBlocks(message.blocks)!
  if (!root.length) return emptyBlocks
  const cancelled = isCancelledAssistantMessage(message)
  const key = presentationKey(message.blocks, thinking ? 'thinking' : 'parent')
  const edits = takeTimelineEdits(key)
  const cached = visibleTimelines.get(edits ? edits.base : key)
  const content =
    !edits && cached?.texts.size === 0
      ? ''
      : getAssistantContentPresentation(
          message,
          message.runtimeDisplayItems && displayOrder(message.runtimeDisplayItems).prose
        ).content.trim()
  if (
    cached &&
    cached.cancelled === cancelled &&
    (cached.texts.has(content) ? content : undefined) === cached.duplicate
  ) {
    if (!edits) return cached.blocks
    const changes: (ChatNarrativeBlock | ChatToolBlock)[] = [...edits.blocks.values()]
    for (const tool of edits.tools?.values() ?? []) changes.push(visibleBlock(tool))
    const updated = !cancelled && editTimeline(cached, changes, content)
    if (updated) {
      for (let i = root.length - edits.appended; i < root.length; i++) {
        const block = root[i]!
        if (block.type === 'text') {
          const text = block.content.trim()
          if (!text) continue
          updated.texts.set(text, (updated.texts.get(text) ?? 0) + 1)
          if (text === content) {
            updated.duplicate = text
            continue
          }
        } else if (block.type === 'thinking') {
          if (!thinking || !block.content.trim()) continue
        } else if (block.type !== 'tool') throw new Error('Unexpected timeline append')
        updated.positions = updated.positions.append(block.id, updated.blocks.length)
        updated.blocks = editProcessingBlock(
          updated.blocks,
          updated.blocks.length,
          block.type === 'tool' ? visibleBlock(block) : block
        )
      }
      retainProcessingEdits(
        cached.blocks,
        updated.blocks,
        changes,
        editProcessingBlock,
        message.runtimeDisplayItems
      )
      visibleTimelines.set(key, updated)
      return updated.blocks
    }
  }
  const source = cancelled ? finalizeBlocks(root, 'done')! : root
  const texts = new BTree<string, number>()
  const positions = new Map<string, number>()
  const blocks: ChatProcessingBlock[] = []
  const items = message.runtimeDisplayItems
  const order = items && displayOrder(items)
  const prose = order?.prose
  // Validate the simple commands-then-reply order during the initial pass.
  // A later child or command can then reuse this exact prefix, even when it
  // is the first raw block to arrive after the reply.
  let last = prose?.ordered && prose.first === prose.last ? -1 : undefined
  for (const block of source) {
    if (block.type === 'thinking' && (!thinking || !block.content.trim())) continue
    if (block.type === 'text') {
      const text = block.content.trim()
      if (!text) continue
      texts.set(text, (texts.get(text) ?? 0) + 1)
      if (text === content) continue
    }
    if (last !== undefined) {
      const slot = order?.positions.get(block.id)
      last = slot?.block && !slot.repeated && slot.first > last ? slot.first : undefined
    }
    if (
      block.type === 'text' ||
      block.type === 'plan' ||
      block.type === 'thinking' ||
      block.type === 'tool'
    )
      positions.set(block.id, blocks.length)
    blocks.push(visibleBlock(block))
  }
  if (last !== undefined && blocks.length && order && items && prose && last < prose.first) {
    const { first, ordered } = prose
    order.timelines.set(blocks, {
      segments: [
        { kind: 'processing', id: blocks[0]!.id, blocks },
        { kind: 'content', id: items[first]!.id, content: ordered, sources: [] },
      ],
      spans: new Map([[first, { first, last: first, segment: 1 }]]),
      locations: {
        get(id) {
          const index = positions.get(id)
          if (index !== undefined) return [{ segment: 0, index }]
        },
      },
      processingAfterText: false,
    })
  }
  visibleTimelines.set(key, {
    cancelled,
    texts,
    duplicate: texts.has(content) ? content : undefined,
    blocks,
    positions: new AppendablePositions(positions),
  })
  return blocks
}

export function projectAssistantTimeline(message: ChatMessage, showThinkingBlocks = false) {
  const blocks = timelineBlocks(message, showThinkingBlocks)
  const order = message.runtimeDisplayItems && displayOrder(message.runtimeDisplayItems, blocks)
  return projectRuntimeAssistantDisplay(message, blocks, false, order)
}

// Hidden reasoning and duplicate reply text move visible rows but leave
// their source positions intact. Keep the same lookup across content edits.
const anchors = new WeakMap<object, (id: string) => number | undefined>()
export function timelineAnchors({ blocks, runtimeDisplayItems }: ChatMessage) {
  const positions = runtimeDisplayItems && displayOrder(runtimeDisplayItems).positions
  const key = positions ?? (blocks && presentationKey(blocks, 'tools'))
  if (!key) return
  let lookup = anchors.get(key)
  if (!lookup) {
    lookup = positions ? id => positions.get(id)?.first : id => blockPosition(blocks!, id)?.index
    anchors.set(key, lookup)
  }
  return lookup
}

interface GroupLayout {
  showThinkingBlocks: boolean
  // Only active tools can switch to background when the turn ends.
  turnEnded?: boolean
  groups: MessageDisplaySegment[]
  positions: AppendablePositions<{ group: number; index: number }, number>
  tail?: ToolSpan
  activeTools: AppendablePositions<ToolSpan, number>
}
interface ToolSpan {
  anchor: string
  group: number
  hasFileChanges: boolean
  input?: boolean
  start: number
}
const groupLayouts = new WeakMap<ChatProcessingBlock[], GroupLayout>()
const editGroup = createIndexedEditor<MessageDisplaySegment>({ stablePositions: true })
const editRow = createIndexedEditor<MessageDisplayRow>({ stablePositions: true })

function adjacentGroup(row: MessageDisplayRow | undefined, key: string) {
  return row?.type === 'tool-group' && toolSummaries.get(row)?.key === key ? row : undefined
}

// A settlement can join both adjacent groups, but never moves the source
// slots of other commands still running in the same turn.
function updateToolRows(
  rows: MessageDisplayRow[],
  slot: number,
  append: boolean,
  block: ChatToolBlock,
  hasFiles: boolean
) {
  const index = append ? rows.length : toolRowIndex(rows, slot)
  const incoming =
    hasFiles && isCompletedPatchTool(block) ? undefined : buildMessageDisplayRows([block], '')[0]
  if (index === undefined) return incoming ? undefined : rows
  const old = append ? undefined : rows[index]
  if (old && (old.type !== 'tool' || old.id !== block.id || old.background)) return
  if (!incoming) return append ? rows : undefined
  let first = index
  let remove = append ? 0 : 1
  let replacement = incoming
  if (incoming.type === 'tool-group') {
    const key = toolActivityGroupKey(block)
    const left = adjacentGroup(rows[index - 1], key)
    const right = adjacentGroup(rows[index + remove], key)
    if (left) first--
    remove += Number(!!left) + Number(!!right)
    if (left || right) replacement = completedGroup([block], left, right)
  }
  const next = editToolRows(rows, first, remove, replacement, remove ? undefined : slot)
  rowActivity.set(next, extendActivity(processingActivity(rows), [incoming], old))
  return next
}

function retainToolGroup(
  layout: GroupLayout,
  next: ChatProcessingBlock[],
  index: number,
  block: ChatToolBlock,
  append: boolean
) {
  if (layout.turnEnded || !isCollapsibleToolBlock(block) || isRequestUserInputBlock(block)) return
  const span = append
    ? layout.tail && !layout.tail.input
      ? layout.tail
      : {
          anchor: block.id,
          group: layout.groups.length,
          hasFileChanges: layout.tail?.hasFileChanges ?? false,
          start: index,
        }
    : layout.activeTools.get(index)
  if (!span || span.input) return
  const previous = layout.groups[span.group]?.rows ?? []
  const rows = updateToolRows(previous, index - span.start, append, block, span.hasFileChanges)
  if (!rows) return
  const groups =
    rows === previous
      ? layout.groups
      : editGroup(layout.groups, span.group, {
          id: 'tool:' + span.anchor,
          kind: 'tool',
          anchor: span.anchor,
          rows,
        })
  groupLayouts.set(next, {
    ...layout,
    groups,
    tail: append ? span : layout.tail,
    activeTools:
      append && isActiveStatus(block.status)
        ? layout.activeTools.append(index, span)
        : layout.activeTools,
    turnEnded: isActiveStatus(block.status) ? false : layout.turnEnded,
  })
}

function editProcessingBlock(
  blocks: ChatProcessingBlock[],
  index: number,
  block: ChatNarrativeBlock | ChatToolBlock
) {
  const next = editBlock(blocks, index, block)
  const layout = groupLayouts.get(blocks)
  if (block.type === 'tool') {
    if (layout) retainToolGroup(layout, next, index, block, index === blocks.length)
    return next
  }
  if (!layout) return next
  const row: MessageDisplayRow = { type: 'narrative', id: block.id, block }
  if (index === blocks.length) {
    const last = layout.groups.at(-1)
    const previous = !layout.tail && last?.kind === 'narrative' ? last : undefined
    const group = previous ?? {
      id: 'narrative:' + block.id,
      anchor: block.id,
      kind: 'narrative' as const,
      rows: [],
    }
    const position = { group: layout.groups.length - Number(!!previous), index: group.rows.length }
    const rows = editRow(group.rows, position.index, row)
    groupLayouts.set(next, {
      ...layout,
      groups: editGroup(layout.groups, position.group, { ...group, rows }),
      positions: layout.positions.append(index, position),
      tail: undefined,
    })
    return next
  }
  const location = layout.positions.get(index)
  if (location) {
    const group = layout.groups[location.group]!
    const rows = editRow(group.rows, location.index, row)
    groupLayouts.set(next, {
      ...layout,
      groups: editGroup(layout.groups, location.group, { ...group, rows }),
    })
  }
  return next
}

export function buildMessageDisplaySegments(
  blocks: ChatProcessingBlock[] | undefined,
  finalContent: string,
  showThinkingBlocks = false,
  turnEnded = false
): MessageDisplaySegment[] {
  const source = blocks ?? []
  const cached = groupLayouts.get(source)
  if (
    !finalContent &&
    cached?.showThinkingBlocks === showThinkingBlocks &&
    (cached.turnEnded === undefined || cached.turnEnded === turnEnded)
  )
    return cached.groups
  const segments: Array<{
    kind: MessageDisplaySegment['kind']
    blocks: ChatProcessingBlock[]
    input: boolean
    scope: { hasFileChanges: boolean }
  }> = []
  let hasActiveTool = false

  for (const block of source) {
    if (block.type === 'tool' && isActiveStatus(block.status)) hasActiveTool = true
    const kind = isCollapsibleToolBlock(block) ? 'tool' : 'narrative'
    const previous = segments.at(-1)
    // A question owns its own card. Split before indexing rows so commands
    // on either side retain their source slots when earlier rows coalesce.
    const input =
      kind === 'tool' &&
      block.type === 'tool' &&
      isRequestUserInputBlock(block) &&
      !isHiddenTool(block)
    const scope = previous?.kind === kind ? previous.scope : { hasFileChanges: false }
    // File summaries still replace patches across the whole tool sequence.
    if (block.type === 'file_changes') scope.hasFileChanges = true
    if (previous?.kind === kind && !previous.input && !input) previous.blocks.push(block)
    else segments.push({ kind, blocks: [block], input, scope })
  }

  const groups: MessageDisplaySegment[] = []
  const positions = new Map<number, { group: number; index: number }>()
  let tail: ToolSpan | undefined
  const activeTools = new Map<number, ToolSpan>()
  let start = 0
  for (const segment of segments) {
    const slots = segment.kind === 'tool' && !finalContent ? ([] as number[]) : undefined
    const rows = buildMessageDisplayRows(segment.blocks, finalContent, {
      slots,
      groupCompletedTools: segment.kind === 'tool',
      hasFileChanges: segment.scope.hasFileChanges,
      showThinkingBlocks,
      turnEnded,
      onNarrative: (offset, index) =>
        positions.set(start + offset, { group: groups.length, index }),
    })
    if (slots) {
      initializeToolRows(rows, slots)
      const span = {
        group: groups.length,
        anchor: segment.blocks[0]!.id,
        hasFileChanges: segment.scope.hasFileChanges,
        input: segment.input,
        start,
      }
      if (segment === segments.at(-1)) tail = span
      if (hasActiveTool && rows.length)
        segment.blocks.forEach((block, i) => {
          if (block.type === 'tool' && isActiveStatus(block.status))
            activeTools.set(start + i, span)
        })
    }
    start += segment.blocks.length
    // Completion changes the rows, never their source segment's identity.
    if (rows.length) {
      const anchor = segment.blocks[0]!.id
      groups.push({ id: `${segment.kind}:${anchor}`, anchor, kind: segment.kind, rows })
    }
  }
  if (!finalContent)
    groupLayouts.set(source, {
      showThinkingBlocks,
      turnEnded: hasActiveTool ? turnEnded : undefined,
      groups,
      positions: new AppendablePositions(positions),
      tail,
      activeTools: new AppendablePositions(activeTools),
    })
  return groups
}

interface Activity {
  stats: ProcessingActivityStats
  active: number
}
const rowActivity = new WeakMap<MessageDisplayRow[], Activity>()

export function isProcessingRowRunning(row: MessageDisplayRow) {
  // Only settled commands enter a group.
  return (
    row.type !== 'tool-group' &&
    !(row.type === 'tool' && row.background) &&
    row.block.status !== 'done' &&
    row.block.status !== 'error'
  )
}

function extendActivity(
  previous: Activity | undefined,
  rows: MessageDisplayRow[],
  removed?: Extract<MessageDisplayRow, { type: 'tool' }>
): Activity {
  const stats: ProcessingActivityStats = previous
    ? { ...previous.stats }
    : { command: 0, file: 0, search: 0, edit: 0, other: 0 }
  let active = previous?.active ?? 0
  const countTool = (kind: ToolActivityKind, amount: number) => {
    if (kind === 'command') stats.command += amount
    else if (kind === 'file') stats.file += amount
    else if (kind === 'search' || kind === 'web') stats.search += amount
    else if (kind === 'edit' || kind === 'create') stats.edit += amount
    else stats.other += amount
  }

  for (const row of rows) {
    if (isProcessingRowRunning(row)) active++
    if (row.type === 'tool-group')
      row.blocks.forEach(block => countTool(getToolActivityKind(block), 1))
    else if (row.type === 'tool') {
      if (row.background) stats.backgroundCommands = (stats.backgroundCommands ?? 0) + 1
      countTool(row.kind, 1)
    } else if (row.type === 'file-changes') {
      stats.edit += row.block.fileChanges.fileCount || row.block.fileChanges.files.length
    }
  }
  if (removed) {
    countTool(removed.kind, -1)
    if (isProcessingRowRunning(removed)) active--
  }
  return { stats, active }
}

export function processingActivity(rows: MessageDisplayRow[]) {
  let result = rowActivity.get(rows)
  if (!result) {
    result = extendActivity(undefined, rows)
    rowActivity.set(rows, result)
  }
  return result
}

export function processingActivityStats(rows: MessageDisplayRow[]): ProcessingActivityStats {
  return processingActivity(rows).stats
}

export function processingSegmentTitle(stats: ProcessingActivityStats): string {
  if (stats.backgroundCommands) return `${stats.backgroundCommands} 条命令在后台运行`
  const toolCount = stats.command + stats.file + stats.search + stats.other
  const onlyEdits = stats.edit > 0 && toolCount === 0
  if (onlyEdits) return `编辑 ${stats.edit} 个文件`
  if (stats.edit > 0) return `调用 ${toolCount} 个工具，编辑 ${stats.edit} 个文件`
  return `调用 ${toolCount} 个工具`
}

const imageGroups = new WeakMap<
  object,
  { images: GeneratedImageArtifact[]; identities: BTree<string, boolean> }
>()
export function generatedImagesFromBlocks(
  blocks: ChatProcessingBlock[] | undefined
): GeneratedImageArtifact[] {
  if (!blocks?.length) return []
  const key = presentationKey(blocks, 'images')
  const cached = imageGroups.get(key)
  if (cached) return cached.images
  const changes = takeTimelineEdits(key)
  const previous = changes && imageGroups.get(changes.base)
  const root = rootProcessingBlocks(blocks)!
  const added = previous && changes ? root.slice(root.length - changes.appended) : root
  // Fork the identity index with the immutable snapshot. Later appends can
  // match earlier workspace paths and aliases without rereading old tools.
  const identities = previous?.identities.clone() ?? new BTree<string, boolean>()
  const incoming = collectToolImages(added, 'Generated image', {
    has: key => identities.has(key),
    add: key => identities.set(key, true),
  })
  const images = previous ? appendHistory(previous.images, incoming) : incoming
  imageGroups.set(key, { images, identities })
  return images
}

// Shell jobs may be grouped as searches or file reads. Keep the original input.
export function toolCommand(block: ChatToolBlock): string | undefined {
  const isScript = isNodeReplToolName(block.toolName)
  if (!isScript && !isCommandToolName(block.toolName)) return
  const keys = isScript ? ['code', 'javascript', 'source'] : ['command', 'cmd', 'commandLine']
  for (const key of keys) {
    const value = getInputField(block, key)
    if (value?.trim()) return value
  }
}

export function getToolActivityKind(block: ChatToolBlock): ToolActivityKind {
  return isWebSearchToolName(block.toolName) ? 'web' : getDesktopToolActivityKind(block)
}

export function processingDurationLabel(
  blocks: ChatProcessingBlock[] | undefined,
  messageCreatedAt: number,
  messageCompletedAt?: number,
  duration?: number
): string {
  const { first: start, last } = processingSummary(blocks)
  const first = start?.createdAt ?? messageCreatedAt
  const end = messageCompletedAt ?? last?.completedAt ?? last?.createdAt ?? first
  const durationMs = duration ?? Math.max(0, end - first)
  return durationMs < 1000 ? '处理完成' : `用时 ${formatMobileDuration(durationMs)}`
}

function formatMobileDuration(durationMs: number): string {
  const seconds = Math.floor(Math.max(durationMs, 0) / 1000)
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remainingSeconds = seconds % 60
  const parts: string[] = []
  if (days > 0) parts.push(`${days}天`)
  if (hours > 0) parts.push(`${hours}小时`)
  if (minutes > 0) parts.push(`${minutes}分钟`)
  if (remainingSeconds > 0 || parts.length === 0) parts.push(`${remainingSeconds}秒`)
  return parts.join(' ')
}

export function shouldCollapseCompletedProcessing(
  blocks: ChatProcessingBlock[] | undefined,
  finalContent: string,
  rows: MessageDisplayRow[],
  status: ChatMessage['status']
): boolean {
  return (
    (status === 'completed' || status === 'failed') &&
    Boolean(finalContent.trim()) &&
    rows.length > 0 &&
    processingSummary(blocks).canCollapse
  )
}

export function buildThinkingPreview(content: string, maximumLength = 96): string {
  const normalized = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[#>*_[\]()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return ''
  const segments = normalized
    .split(/[。！？!?]+|\.(?=\s|$)/)
    .map(segment => segment.trim())
    .filter(Boolean)
  const preview = segments.at(-1) ?? normalized
  return preview.length <= maximumLength
    ? preview
    : `${preview.slice(0, Math.max(0, maximumLength - 3))}...`
}

export function fileChangeLabel(file: ChatFileChangeItem, running: boolean): string {
  const filename = basename(file.path)
  if (running) {
    if (file.changeType === 'created') return `正在创建 ${filename}`
    if (file.changeType === 'deleted') return `正在删除 ${filename}`
    if (file.changeType === 'renamed') return `正在重命名 ${filename}`
    return `正在编辑 ${filename}`
  }
  if (file.changeType === 'created') return `已创建 ${filename}`
  if (file.changeType === 'deleted') return `已删除 ${filename}`
  if (file.changeType === 'renamed') return `已重命名 ${filename}`
  return `已编辑 ${filename}`
}

function toolActivityGroupKey(block: ChatToolBlock): string {
  return normalizeToolName(block.toolName) === 'web_search'
    ? 'web-search'
    : getToolActivityKind(block)
}

function isCompletedPatchTool(block: ChatToolBlock): boolean {
  return block.status === 'done' && isPatchApplyToolName(block.toolName)
}

function isStandaloneTool(block: ChatToolBlock): boolean {
  if (isContextCompactionToolName(block.toolName)) return true
  const payload = asRecord(block.renderPayload)
  return payload.kind === 'request_user_input' || payload.kind === 'image_generation'
}

function isCollapsibleToolBlock(block: ChatProcessingBlock): boolean {
  if (block.type === 'file_changes') return true
  if (block.type !== 'tool') return false
  return !isGuidanceToolName(block.toolName) && !isContextCompactionToolName(block.toolName)
}

function isHiddenTool(block: ChatToolBlock): boolean {
  const name = normalizeToolName(block.toolName)
  return HIDDEN_TOOLS.has(name) || (name === 'runtime_reconnecting' && block.status === 'done')
}

function mergeFileChangesBlocks(blocks: ChatFileChangesBlock[]): ChatFileChangesBlock {
  if (blocks.length === 1) return blocks[0] as ChatFileChangesBlock
  const first = blocks[0] as ChatFileChangesBlock
  const latest = blocks.at(-1) as ChatFileChangesBlock
  const summary = mergeFileChangesSummaries(blocks.map(block => block.fileChanges))
  return {
    ...latest,
    id: `file-changes-${first.id}`,
    createdAt: Math.min(...blocks.map(block => block.createdAt)),
    fileChanges: summary,
  }
}

function basename(path: string): string {
  return path.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? path
}

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
