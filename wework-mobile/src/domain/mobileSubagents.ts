import BTree from 'sorted-btree'
import {
  nestWorkbenchProcessingBlocks,
  projectWorkbenchSubagentActivity,
  type WorkbenchProcessingBlock,
} from '../../../packages/chat-core/src/workbench-message-reducer'
import type { ChatMessage, ChatSubagentBlock } from '@/types/runtime'
import { ItemRows } from './transcriptRows'

export function mobileSubagentId(block: ChatSubagentBlock): string {
  return block.agentThreadId ?? block.agentId ?? block.id
}

type Agents = Map<string, ChatSubagentBlock>
interface AgentIndex {
  rows: BTree<number, Agents>
  owners: ItemRows<ChatSubagentBlock>
  active: number
  ordered?: ChatSubagentBlock[]
}
const agentRows = new WeakMap<ChatMessage[], AgentIndex>()

function projectAgents(message: ChatMessage) {
  if (!message.blocks?.length) return
  const blocks = message.blocks.flatMap<WorkbenchProcessingBlock<unknown>>(block => {
    if (block.type === 'thinking' || block.type === 'text' || block.type === 'plan')
      return [{ ...block, type: block.type }]
    if (block.type === 'tool' || block.type === 'file_changes' || block.type === 'subagent')
      return [block]
    return []
  })
  const projected = projectWorkbenchSubagentActivity(blocks)
  if (!projected.some(block => block.type === 'subagent')) return
  const agents: Agents = new Map()
  const collect = (children: WorkbenchProcessingBlock<unknown>[]) => {
    for (const child of children) {
      if (child.type !== 'subagent') continue
      // Projected children preserve their runtime file-change contract.
      const agent = child as ChatSubagentBlock
      agents.set(mobileSubagentId(agent), agent)
      collect(child.children ?? [])
    }
  }
  collect(nestWorkbenchProcessingBlocks(projected))
  return agents.size ? agents : undefined
}

function updateRow(summary: AgentIndex, index: number, agents?: Agents) {
  const ids = new Set(summary.rows.get(index)?.keys())
  for (const id of agents?.keys() ?? []) ids.add(id)
  for (const id of ids) {
    const before = summary.owners.latest(id)
    summary.owners.set(id, index, agents?.get(id))
    const after = summary.owners.latest(id)
    if (before && mobileSubagentActive(before)) summary.active--
    if (after && mobileSubagentActive(after)) summary.active++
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
  const agents = sameBlocks ? undefined : projectAgents(next[index]!)
  if (sameBlocks || (!agents && !summary.rows.has(index))) {
    agentRows.set(next, summary)
    return
  }
  const updated = {
    rows: summary.rows.clone(),
    owners: summary.owners.clone(),
    active: summary.active,
  }
  updateRow(updated, index, agents)
  agentRows.set(next, updated)
}

export function mobileSubagentSummary(messages: ChatMessage[]) {
  const cached = agentRows.get(messages)
  if (cached) return cached
  const summary: AgentIndex = { rows: new BTree(), owners: new ItemRows(), active: 0 }
  for (const [index, message] of messages.entries()) {
    const agents = projectAgents(message)
    if (agents) updateRow(summary, index, agents)
  }
  agentRows.set(messages, summary)
  return summary
}

/** Match DesktopWorkbenchMain's overview: latest block per child identity, including descendants. */
export function collectMobileSubagents(messages: ChatMessage[]): ChatSubagentBlock[] {
  const summary = mobileSubagentSummary(messages)
  if (!summary.ordered) {
    const conversations: Agents = new Map()
    for (const agents of summary.rows.values()) {
      for (const [id, block] of agents) conversations.set(id, block)
    }
    summary.ordered = [...conversations.values()]
  }
  return summary.ordered
}

export function mobileSubagentActive(block: ChatSubagentBlock): boolean {
  return block.status !== 'done' && block.status !== 'error'
}
