import BTree from 'sorted-btree'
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
import { createIndexedEditor } from './transcriptRows'
import { displayOrder, retainProcessingEdits } from './mobileDisplayItems'
import {
  getToolActivityKind as getDesktopToolActivityKind,
  isWebSearchToolName,
  summarizeToolBlocks,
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
import {
  getGeneratedImages,
  type GeneratedImageArtifact,
} from '../../../packages/chat-core/src/generated-images'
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

export function buildMessageDisplayRows(
  blocks: ChatProcessingBlock[] | undefined,
  finalContent: string,
  options: {
    groupCompletedTools?: boolean
    showThinkingBlocks?: boolean
    turnEnded?: boolean
    onNarrative?: (blockIndex: number, rowIndex: number) => void
  } = {}
): MessageDisplayRow[] {
  const source = blocks ?? []
  const groupCompletedTools = options.groupCompletedTools ?? true
  const rows: MessageDisplayRow[] = []
  const hasFileChanges = source.some(block => block.type === 'file_changes')
  let completedTools: ChatToolBlock[] = []
  let completedGroupKey: string | null = null
  let consecutiveFileChanges: ChatFileChangesBlock[] = []

  const flushCompletedTools = () => {
    if (!completedTools.length) return
    const kind = getGroupKind(completedTools)
    rows.push({
      type: 'tool-group',
      id: `tool-group-${completedTools[0]?.id}`,
      blocks: completedTools,
      kind,
      label: summarizeToolActivity(completedTools),
      failed: completedTools.some(block => block.status === 'error'),
    })
    completedTools = []
    completedGroupKey = null
  }

  const flushFileChanges = () => {
    if (!consecutiveFileChanges.length) return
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
  positions: Map<string, number>
}
const visibleTimelines = new WeakMap<object, VisibleTimeline>()
const editBlock = createIndexedEditor<ChatProcessingBlock>()

// Live output belongs to the immutable transcript. The timeline presents
// the command input and status, so never cache a partial output here.
function visibleBlock(block: ChatProcessingBlock) {
  if (block.type !== 'tool' || !isActiveStatus(block.status) || block.toolOutput === undefined)
    return block
  const { toolOutput: _output, ...visible } = block
  return visible
}

// Empty prose or an exact copy of the final reply can change segment boundaries.
// Otherwise only the edited narrative rows and their owning segments change.
function editTimeline(previous: VisibleTimeline, edits: ChatNarrativeBlock[], content: string) {
  const texts = previous.texts.clone()
  let blocks = previous.blocks
  for (const block of edits) {
    const index = previous.positions.get(block.id)
    const text = block.content.trim()
    if (index === undefined || !text || (block.type === 'text' && text === content)) return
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
    const narratives = [...edits.blocks.values()]
    const updated = !cancelled && editTimeline(cached, narratives, content)
    if (updated) {
      for (let i = root.length - edits.appended; i < root.length; i++) {
        updated.blocks = editBlock(updated.blocks, updated.blocks.length, visibleBlock(root[i]!))
      }
      retainProcessingEdits(
        cached.blocks,
        updated.blocks,
        narratives,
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
  for (const block of source) {
    if (block.type === 'thinking' && (!thinking || !block.content.trim())) continue
    if (block.type === 'text') {
      const text = block.content.trim()
      if (!text) continue
      texts.set(text, (texts.get(text) ?? 0) + 1)
      if (text === content) continue
    }
    if (block.type === 'text' || block.type === 'plan' || block.type === 'thinking')
      positions.set(block.id, blocks.length)
    blocks.push(visibleBlock(block))
  }
  visibleTimelines.set(key, {
    cancelled,
    texts,
    duplicate: texts.has(content) ? content : undefined,
    blocks,
    positions,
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
  positions: Map<number, { group: number; index: number }>
}
const groupLayouts = new WeakMap<ChatProcessingBlock[], GroupLayout>()
const editGroup = createIndexedEditor<MessageDisplaySegment>()
const editRow = createIndexedEditor<MessageDisplayRow>()

function editProcessingBlock(
  blocks: ChatProcessingBlock[],
  index: number,
  block: ChatNarrativeBlock | ChatToolBlock
) {
  const next = editBlock(blocks, index, block)
  if (block.type === 'tool') return next
  const layout = groupLayouts.get(blocks)
  const location = layout?.positions.get(index)
  if (layout && location) {
    const group = layout.groups[location.group]!
    const rows = editRow(group.rows, location.index, { type: 'narrative', id: block.id, block })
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
  const segments: Array<{ kind: MessageDisplaySegment['kind']; blocks: ChatProcessingBlock[] }> = []
  let hasActiveTool = false

  for (const block of source) {
    if (block.type === 'tool' && isActiveStatus(block.status)) hasActiveTool = true
    const kind = isCollapsibleToolBlock(block) ? 'tool' : 'narrative'
    const previous = segments.at(-1)
    if (previous?.kind === kind) previous.blocks.push(block)
    else segments.push({ kind, blocks: [block] })
  }

  const groups: MessageDisplaySegment[] = []
  const positions = new Map<number, { group: number; index: number }>()
  let start = 0
  for (const segment of segments) {
    const rows = buildMessageDisplayRows(segment.blocks, finalContent, {
      groupCompletedTools: segment.kind === 'tool',
      showThinkingBlocks,
      turnEnded,
      onNarrative: (offset, index) =>
        positions.set(start + offset, { group: groups.length, index }),
    })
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
      positions,
    })
  return groups
}

export function processingActivityStats(rows: MessageDisplayRow[]): ProcessingActivityStats {
  const stats: ProcessingActivityStats = { command: 0, file: 0, search: 0, edit: 0, other: 0 }
  const addTool = (block: ChatToolBlock) => {
    const kind = getToolActivityKind(block)
    if (kind === 'command') stats.command += 1
    else if (kind === 'file') stats.file += 1
    else if (kind === 'search' || kind === 'web') stats.search += 1
    else if (kind === 'edit' || kind === 'create') stats.edit += 1
    else stats.other += 1
  }

  for (const row of rows) {
    if (row.type === 'tool-group') row.blocks.forEach(addTool)
    else if (row.type === 'tool') {
      if (row.background) stats.backgroundCommands = (stats.backgroundCommands ?? 0) + 1
      addTool(row.block)
    } else if (row.type === 'file-changes') {
      stats.edit += row.block.fileChanges.fileCount || row.block.fileChanges.files.length
    }
  }
  return stats
}

export function processingSegmentTitle(stats: ProcessingActivityStats): string {
  if (stats.backgroundCommands) return `${stats.backgroundCommands} 条命令在后台运行`
  const toolCount = stats.command + stats.file + stats.search + stats.other
  const onlyEdits = stats.edit > 0 && toolCount === 0
  if (onlyEdits) return `编辑 ${stats.edit} 个文件`
  if (stats.edit > 0) return `调用 ${toolCount} 个工具，编辑 ${stats.edit} 个文件`
  return `调用 ${toolCount} 个工具`
}

const imageGroups = new WeakMap<object, GeneratedImageArtifact[]>()
export function generatedImagesFromBlocks(
  blocks: ChatProcessingBlock[] | undefined
): GeneratedImageArtifact[] {
  if (!blocks?.length) return []
  const key = presentationKey(blocks, 'tools')
  const cached = imageGroups.get(key)
  if (cached) return cached
  const images = getGeneratedImages(rootProcessingBlocks(blocks)!, 'Generated image')
  imageGroups.set(key, images)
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

export function summarizeToolActivity(blocks: ChatToolBlock[]): string {
  return summarizeToolBlocks(blocks)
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

function getGroupKind(blocks: ChatToolBlock[]): ToolActivityKind {
  const kinds = blocks.map(getToolActivityKind)
  const primary = kinds.filter(kind => kind !== 'tool')
  const first = primary[0]
  return first && primary.every(kind => kind === first) ? first : 'tool'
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
