import BTree from 'sorted-btree'
import type { RuntimeConversationTurn as Turn } from '../../../packages/chat-core/src/runtime-conversation'
import { prependHistory } from '../../../packages/chat-core/src/runtime-history-pages'
import type { ChatMessage, RuntimeTranscriptMessage } from '@/types/runtime'
import { chatReducer } from './chatReducer'
import { applyActivityDelta } from './messageActivity'
import { retainFlatSubagentRows } from './mobileSubagents'
import { isRequestUserInputBlock, retainPendingMobileUserInput } from './requestUserInput'
import { replaceStreamRow } from './transcriptRows'

// Only reuse the index while both native and rendered snapshots are unchanged.
const indexed = new WeakMap<Turn, { row: ChatMessage; ids: BTree<string, true> }>()

function indexFlatItems(turn: Turn, row: ChatMessage, ids: BTree<string, true>, prefix: boolean) {
  const display = row.runtimeDisplayItems
  if (!display?.length || display.length !== turn.items.length) return false
  let position = -Infinity
  let blockIndex = 0
  for (const [index, item] of turn.items.entries()) {
    if (
      item.position === undefined ||
      item.position <= position ||
      item.id !== display[index]?.id ||
      item.type !== display[index]?.type ||
      ids.has(item.id)
    )
      return false
    ids.set(item.id, true)
    position = item.position
    if (!prefix && item.type === 'assistant_text') continue
    const block = row.blocks?.[blockIndex++]
    if (
      item.type !== 'block' ||
      item.block.id !== item.id ||
      !block ||
      block.id !== item.id ||
      block.parentToolUseId ||
      block.type === 'subagent' ||
      (prefix && block.type === 'file_changes') ||
      (block.type === 'tool' && isRequestUserInputBlock(block))
    )
      return false
  }
  return blockIndex === (row.blocks?.length ?? 0)
}

// A page of independent blocks cannot move a prompt, change prose, answer a
// question or own a child. Keep the three sequences in the same page order.
// Overlaps and changes in ownership still require the shared turn projection.
export function prependPositionedBlocks(
  earlier: Turn,
  current: Turn,
  messages: RuntimeTranscriptMessage[],
  live: ChatMessage[]
) {
  const row = live[0]
  const front = current.items[0]?.position
  const end = earlier.items.at(-1)?.position
  if (
    earlier.orderOnly ||
    current.orderOnly ||
    earlier.itemMerge ||
    current.itemMerge ||
    earlier.fileChanges ||
    earlier.clientUserMessageId ||
    current.clientUserMessageId ||
    end === undefined ||
    front === undefined ||
    end >= front ||
    messages.length !== 1 ||
    row?.role !== 'assistant' ||
    row.id !== messages[0]?.id ||
    row.subtaskId !== current.id ||
    !row.runtimeDisplayItems ||
    row.runtimeClientUserMessageId
  )
    return

  const prefix = chatReducer([], { type: 'replace', messages })[0]
  if (!prefix?.blocks?.length || !prefix.runtimeDisplayItems) return
  const saved = indexed.get(current)
  const known = saved?.row === row ? saved.ids : undefined
  const ids = known?.clone() ?? new BTree<string, true>()
  if (!known && !indexFlatItems(current, row, ids, false)) return
  if (!indexFlatItems(earlier, prefix, ids, true)) return

  const joined = {
    ...current,
    position: earlier.position,
    items: prependHistory(earlier.items, current.items, 0),
  }
  const updated = {
    ...row,
    blocks: prependHistory(prefix.blocks, row.blocks ?? [], 0),
    runtimeDisplayItems: prependHistory(prefix.runtimeDisplayItems, row.runtimeDisplayItems, 0),
  }
  indexed.set(joined, { row: updated, ids })
  const next = replaceStreamRow(live, 0, updated)
  retainFlatSubagentRows(live, next, prefix.blocks)
  retainPendingMobileUserInput(live, next)
  return { joined, next: applyActivityDelta(live, next, 0) }
}
