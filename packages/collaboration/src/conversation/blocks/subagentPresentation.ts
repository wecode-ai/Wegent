import type { ProcessingBlock, SubagentBlock } from './types'

export type OpenSubagent = (activityId: string) => void

type Translate = (key: string, options?: Record<string, string | number>) => string

// A spawn already has an anchor before the runtime assigns its child thread.
export function getProcessingAnchor(block: ProcessingBlock) {
  return block.type === 'subagent' ? (block.anchorBlockId ?? block.id) : block.id
}

export function getSubagentConversationId(block: SubagentBlock) {
  return block.agentThreadId ?? block.agentId ?? block.id
}

export function getSubagentName(block: SubagentBlock, t: Translate): string {
  return (
    block.title ||
    block.description?.trim() ||
    block.agentType ||
    (block.agentId ? shortAgentId(block.agentId) : t('subagent.agent'))
  )
}

export function getSubagentPreview(block: SubagentBlock, t: Translate): string {
  if (block.output?.trim()) return block.output.trim()
  if (block.summary?.trim()) return block.summary.trim()
  const lastText = [...(block.children ?? [])]
    .reverse()
    .find(child => child.type === 'text' && child.content.trim())
  if (lastText?.type === 'text') return lastText.content.trim()
  if (block.description?.trim()) return block.description.trim()
  return getSubagentState(block) === 'working' ? t('subagent.working') : t('subagent.no_output')
}

export function getSubagentState(block: SubagentBlock) {
  if (block.agentStatus === 'interrupted') return 'interrupted'
  if (block.status === 'error') return 'failed'
  if (block.status === 'done') return 'done'
  return 'working'
}

export function groupSubagentsByState(blocks: SubagentBlock[]) {
  const groups: Record<ReturnType<typeof getSubagentState>, SubagentBlock[]> = {
    working: [],
    failed: [],
    interrupted: [],
    done: [],
  }
  for (const block of blocks) groups[getSubagentState(block)].push(block)
  return Object.entries(groups)
}

export function getSubagentStatus(block: SubagentBlock, t: Translate): string {
  return t(`subagent.status_${getSubagentState(block)}`)
}

function shortAgentId(agentId: string): string {
  const normalized = agentId.replace(/^thread:/, '').trim()
  return normalized.length > 8 ? `Agent ${normalized.slice(-8)}` : normalized || 'Agent'
}
