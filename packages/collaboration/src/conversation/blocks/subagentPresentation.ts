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

export function getSubagentName(
  block: SubagentBlock,
  t: Translate,
  layout: 'inline' | 'overview' = 'inline'
): string {
  return (
    block.title ||
    (layout === 'inline' && block.description?.trim()) ||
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
  return Object.entries(groups) as [keyof typeof groups, SubagentBlock[]][]
}

export function getSubagentStatus(block: SubagentBlock, t: Translate): string {
  return t(`subagent.status_${getSubagentState(block)}`)
}

function shortAgentId(agentId: string): string {
  const normalized = agentId.replace(/^thread:/, '').trim()
  return normalized.length > 8 ? `Agent ${normalized.slice(-8)}` : normalized || 'Agent'
}

export const MAX_INLINE_SUBAGENTS = 3

export function createSubagentCounts() {
  return {
    total: 0,
    working: 0,
    done: 0,
    failed: 0,
    interrupted: 0,
    sample: [] as SubagentBlock[],
    firstProblem: undefined as string | undefined,
  }
}

export type SubagentCounts = ReturnType<typeof createSubagentCounts>

export function countSubagent(counts: SubagentCounts, block: SubagentBlock) {
  const state = getSubagentState(block)
  counts.total++
  counts[state]++
  if (state === 'failed' || state === 'interrupted')
    counts.firstProblem ??= getProcessingAnchor(block)
  // Retain one destination after completion, otherwise preview only active agents.
  if (state === 'working' && counts.working === 1) counts.sample.length = 0
  if (
    !counts.sample.length ||
    (state === 'working' && counts.sample.length < MAX_INLINE_SUBAGENTS)
  ) {
    counts.sample.push(block)
  }
}
