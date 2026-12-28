import {
  getAssistantContentPresentation,
  isCancelledAssistantMessage,
  projectRuntimeAssistantDisplay,
} from '../../../packages/chat-core/src/runtime-turn-projection'
import { finalizeBlocks } from './mobileProcessingBlocks'
import { commandExecutionPayload } from '../../../packages/chat-core/src/command-execution'
import {
  getToolActivityKind as getDesktopToolActivityKind,
  isWebSearchToolName,
  summarizeToolBlocks,
  type ToolActivityKind as DesktopToolActivityKind,
} from '../../../packages/collaboration/src/conversation/blocks/toolBlockActivity'
import {
  isContextCompactionToolName,
  isGuidanceToolName,
  isPatchApplyToolName,
} from '../../../packages/collaboration/src/conversation/blocks/toolBlockKinds'
import { getDurationParts } from '../../../packages/collaboration/src/conversation/blocks/processingDuration'
import { fileChangesSourceKey, mergeFileChangesSummaries } from './mobileFileChanges'
import type { GeneratedImageArtifact } from '../../../packages/chat-core/src/generated-images'
import { prepareToolImageGallery } from '../../../packages/collaboration/src/conversation/assistantImageGallery'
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
      failures: number
    }

export interface MessageDisplaySegment {
  id: string
  kind: 'tool' | 'narrative'
  rows: MessageDisplayRow[]
}

export interface ProcessingActivityStats {
  backgroundCommands?: number
  failures?: number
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
  options: { groupCompletedTools?: boolean; turnEnded?: boolean } = {}
): MessageDisplayRow[] {
  const source = blocks ?? []
  const groupCompletedTools = options.groupCompletedTools ?? true
  const rows: MessageDisplayRow[] = []
  const hasFileChanges = source.some(block => block.type === 'file_changes')
  let completedTools: ChatToolBlock[] = []
  let completedGroupKey: string | null = null
  let failures = 0
  let consecutiveFileChanges: ChatFileChangesBlock[] = []

  const flushCompletedTools = () => {
    if (!completedTools.length) return
    const kind = getToolActivityKind(completedTools[0]!)
    rows.push({
      type: 'tool-group',
      id: `tool-group-${completedTools[0]?.id}`,
      blocks: completedTools,
      kind,
      label: summarizeToolActivity(completedTools),
      failures,
    })
    completedTools = []
    completedGroupKey = null
    failures = 0
  }

  const flushFileChanges = () => {
    if (!consecutiveFileChanges.length) return
    const block = mergeFileChangesBlocks(consecutiveFileChanges)
    rows.push({ type: 'file-changes', id: block.id, block })
    consecutiveFileChanges = []
  }

  for (const block of source) {
    if (block.type === 'subagent') continue
    if (block.type === 'thinking') continue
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
      if (block.status === 'error') failures += 1
      completedTools.push(block)
      continue
    }

    flushCompletedTools()
    flushFileChanges()
    if (block.type === 'text' && block.content.trim() === finalContent.trim()) continue
    if (block.content.trim()) rows.push({ type: 'narrative', id: block.id, block })
  }

  flushCompletedTools()
  flushFileChanges()
  return rows
}

export function projectAssistantTimeline(message: ChatMessage) {
  const { content } = getAssistantContentPresentation(message)
  const source = isCancelledAssistantMessage(message)
    ? finalizeBlocks(message.blocks, 'done')
    : message.blocks
  const blocks = (source ?? []).filter(
    block =>
      block.type !== 'thinking' &&
      block.type !== 'subagent' &&
      (block.type !== 'text' ||
        (Boolean(block.content.trim()) && block.content.trim() !== content.trim()))
  )
  return projectRuntimeAssistantDisplay(message, blocks)
}

export function buildMessageDisplaySegments(
  blocks: ChatProcessingBlock[] | undefined,
  finalContent: string,
  turnEnded = false
): MessageDisplaySegment[] {
  const source = blocks ?? []
  const segments: Array<{ kind: MessageDisplaySegment['kind']; blocks: ChatProcessingBlock[] }> = []

  for (const block of source) {
    const kind = isCollapsibleToolBlock(block) ? 'tool' : 'narrative'
    const previous = segments.at(-1)
    if (previous?.kind === kind) previous.blocks.push(block)
    else segments.push({ kind, blocks: [block] })
  }

  return segments.flatMap(segment => {
    const rows = buildMessageDisplayRows(segment.blocks, finalContent, {
      groupCompletedTools: segment.kind === 'tool',
      turnEnded,
    })
    return rows.length
      ? // Match PC segment ownership: completion changes rows, not the source segment.
        [{ id: `${segment.kind}:${segment.blocks[0]!.id}`, kind: segment.kind, rows }]
      : []
  })
}

export function processingActivityStats(rows: MessageDisplayRow[]): ProcessingActivityStats {
  const stats: ProcessingActivityStats = { command: 0, file: 0, search: 0, edit: 0, other: 0 }
  for (const row of rows) {
    if (row.type === 'file-changes') {
      stats.edit += row.block.fileChanges.fileCount || row.block.fileChanges.files.length
      continue
    }
    if (row.type === 'narrative') continue
    const group = row.type === 'tool-group'
    const count = group ? row.blocks.length : 1
    const failures = group ? row.failures : Number(row.block.status === 'error')
    if (failures) stats.failures = (stats.failures ?? 0) + failures
    if (!group && row.background) stats.backgroundCommands = (stats.backgroundCommands ?? 0) + 1
    if (row.kind === 'command') stats.command += count
    else if (row.kind === 'file') stats.file += count
    else if (row.kind === 'search' || row.kind === 'web') stats.search += count
    else if (row.kind === 'edit' || row.kind === 'create') stats.edit += count
    else stats.other += count
  }
  return stats
}

export function processingSegmentTitle(stats: ProcessingActivityStats): string {
  if (stats.backgroundCommands) return `${stats.backgroundCommands} 条命令在后台运行`
  const toolCount = stats.command + stats.file + stats.search + stats.other
  if (!toolCount && stats.edit) return `编辑 ${stats.edit} 个文件`
  const title =
    stats.command === toolCount
      ? `执行 ${toolCount} 条命令`
      : stats.search === toolCount
        ? `搜索 ${toolCount} 次`
        : stats.file === toolCount
          ? `读取文件 ${toolCount} 次`
          : `调用 ${toolCount} 个工具`
  return stats.edit ? `${title} · 编辑 ${stats.edit} 个文件` : title
}

export function generatedImagesFromBlocks(
  blocks: ChatProcessingBlock[] | undefined
): GeneratedImageArtifact[] {
  return prepareToolImageGallery(blocks ?? [], 'Generated image').images
}

export function getToolActivityKind(block: ChatToolBlock): ToolActivityKind {
  return isWebSearchToolName(block.toolName) ? 'web' : getDesktopToolActivityKind(block)
}

export function summarizeToolActivity(blocks: ChatToolBlock[]): string {
  return summarizeToolBlocks(blocks)
}

// Native unit formatters can rescale minutes to seconds on iOS.
const durationUnits = { day: '天', hour: '小时', minute: '分', second: '秒' }

export function processingDurationLabel(
  blocks: ChatProcessingBlock[] | undefined,
  messageCreatedAt: number,
  messageCompletedAt?: number,
  duration?: number
): string {
  const visible = blocks?.filter(block => block.type !== 'thinking') ?? []
  const first = visible[0]?.createdAt ?? messageCreatedAt
  const last = visible.at(-1)
  const end = messageCompletedAt ?? last?.completedAt ?? last?.createdAt ?? first
  const durationMs = duration ?? Math.max(0, end - first)
  if (durationMs < 1000) return '处理完成'
  const elapsed = getDurationParts(durationMs)
    .map(([value, unit]) => value + durationUnits[unit])
    .join('')
  return `用时 ${elapsed}`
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
    !blocks?.some(block => block.type === 'plan' && block.content.trim()) &&
    !blocks?.some(block => block.status !== 'done' && block.status !== 'error')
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
