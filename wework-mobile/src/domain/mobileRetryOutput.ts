import { stripCodexUiDirectives } from '../../../packages/chat-core/src/codex-directives'
import {
  createResponseApiStreamState,
  emitResponseApiEvent,
} from '../../../packages/chat-core/src/response-api-stream'
import type { ChatChunkPayload } from '../../../packages/chat-core/src/runtime-stream-types'
import type { ChatMessage } from '@/types/runtime'
import {
  displayOrder,
  dropLastDisplayItem,
  upsertDisplayItem,
  withDisplayItems,
} from './mobileDisplayItems'
import { hasTextGap } from './mobileMessageFields'
import { dropLastProcessBlock, replaceBlockContents, indexedRootPosition } from './mobileSubagents'

// A null value marks a withdrawal. Only later evidence for this exact item
// can restore it. A snapshot can be ahead of the last observed partial text.
export type RetryItems = Map<string, { content: string; complete?: boolean } | null>

export function withdrawOutput(ids: string[], pending: RetryItems = new Map()) {
  for (const id of ids) pending.set(id, null)
  return pending
}

export function streamOutputChunk(name: string, payload: Record<string, unknown>) {
  let chunk: ChatChunkPayload | undefined
  emitResponseApiEvent(
    {
      onChatChunk(value) {
        chunk = value
      },
    },
    name,
    payload,
    createResponseApiStreamState()
  )
  return chunk
}

export function reconcileRetryRow(row: ChatMessage, pending: RetryItems) {
  let proseChanged = false

  function update<T extends { id: string; type: string }>(item: T): T | undefined {
    const replacement = pending.get(item.id)
    if (replacement === null) {
      if (item.type === 'assistant_text') proseChanged = true
      return
    }
    if (
      !replacement ||
      (item.type !== 'assistant_text' && item.type !== 'text') ||
      !('content' in item) ||
      typeof item.content !== 'string'
    )
      return item
    // Project once per assembled reply, after offsets and fences settle.
    const content =
      item.type === 'assistant_text'
        ? stripCodexUiDirectives(replacement.content)
        : replacement.content
    if (
      item.content === content ||
      (!replacement.complete && (hasTextGap(replacement) || item.content.startsWith(content)))
    )
      return item
    if (item.type === 'assistant_text') proseChanged = true
    return { ...item, content, contentOriginalChars: undefined }
  }

  function reconcile<T extends { id: string; type: string }>(
    source: T[],
    locate: (id: string) => number | undefined,
    edit: (items: T[], index: number, item: T) => T[],
    drop: (items: T[]) => T[]
  ) {
    // Replayed pages may repeat IDs or already contain later items. Compact
    // those structural changes once in source order, never once per event.
    function compact() {
      let changed = false
      const result: T[] = []
      for (const item of source) {
        const replacement = update(item)
        if (replacement !== item) changed = true
        if (replacement) result.push(replacement)
      }
      return changed ? result : source
    }
    let result = source
    let end = source.length
    let removed = 0
    for (const id of pending.keys()) {
      const index = locate(id)
      if (index === undefined) continue
      if (index < 0) return compact()
      const item = source[index]!
      const next = update(item)
      if (!next) {
        removed++
        end = Math.min(end, index)
      } else if (next !== item) result = edit(result, index, next)
    }
    if (end + removed !== source.length) return compact()
    while (result.length > end) result = drop(result)
    return result
  }

  // A finalized item can be visible prose and a hidden process block under
  // the same ID. Apply the retry to both collections independently.
  const display = row.runtimeDisplayItems
  const items =
    display &&
    reconcile(
      display,
      id => {
        const slot = displayOrder(display).positions.get(id)
        return slot?.repeated ? -1 : slot?.first
      },
      (source, _index, item) => upsertDisplayItem(source, item),
      dropLastDisplayItem
    )
  const source = row.blocks
  const blocks =
    source &&
    reconcile(
      source,
      id => indexedRootPosition(source, id),
      replaceBlockContents,
      dropLastProcessBlock
    )
  if (items === display && blocks === source) return row
  const content = items && proseChanged ? withDisplayItems(items).content : row.content
  // Match the shared projection: a completed, empty segment before guidance
  // has no row. Keep the live placeholder and any independently visible result.
  if (
    row.status === 'completed' &&
    row.runtimeStatus !== 'cancelled' &&
    !content &&
    !items?.length &&
    !blocks?.length &&
    !row.stoppedNotice &&
    !row.fileChanges &&
    !row.error &&
    !row.attachments?.length &&
    !row.streamingThinkingContent
  )
    return null
  return { ...row, content, runtimeDisplayItems: items, blocks }
}
