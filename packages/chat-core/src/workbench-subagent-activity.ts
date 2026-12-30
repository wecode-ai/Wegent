// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  WorkbenchProcessingBlock,
  WorkbenchSubagentBlock,
  WorkbenchToolBlock,
  WorkbenchToolBlockStatus,
} from './workbench-message-reducer'

// A status-only update may omit the native path even when the spawn supplied it.
export function retainSubagentPath<T extends WorkbenchProcessingBlock>(
  previous: WorkbenchProcessingBlock | undefined,
  next: T
): T {
  if (
    previous?.type === 'subagent' &&
    next.type === 'subagent' &&
    previous.agentPath &&
    !next.agentPath &&
    subagentIdentity(previous) === subagentIdentity(next)
  )
    return { ...next, agentPath: previous.agentPath }
  return next
}

export function projectWorkbenchSubagentActivity<TFileChanges>(
  blocks: WorkbenchProcessingBlock<TFileChanges>[]
): WorkbenchProcessingBlock<TFileChanges>[] {
  const explicitSubagents = new Map<string, WorkbenchSubagentBlock<TFileChanges>>()
  const waits = new Set<WorkbenchToolBlock>()
  const spawnBlocks = new Set<WorkbenchToolBlock>()
  for (const block of blocks) {
    if (block.type === 'subagent') {
      // Runtime history can already have grouped a worker's tools under its block.
      // Resolve spawns and waits within that worker, independent of sibling teams.
      const children = block.children?.length
        ? projectWorkbenchSubagentActivity(block.children)
        : block.children
      const identity = subagentIdentity(block)
      const next = children === block.children ? block : { ...block, children }
      explicitSubagents.set(identity, retainSubagentPath(explicitSubagents.get(identity), next))
    }
    if (block.type !== 'tool') continue
    const name = normalizedCoordinationToolName(block.toolName)
    if (name === 'wait' || name.endsWith('waitagent')) waits.add(block)
    else if (name.endsWith('spawnagent')) spawnBlocks.add(block)
  }
  if (!explicitSubagents.size && !waits.size && !spawnBlocks.size) return blocks
  const waitStatus = indexWaitOutcomes(waits)
  const projected: WorkbenchProcessingBlock<TFileChanges>[] = []
  const consumedSubagents = new Set<string>()

  for (const block of blocks) {
    if (block.type === 'subagent') continue
    if (block.type === 'tool' && waits.has(block)) continue
    if (block.type !== 'tool' || !spawnBlocks.has(block)) {
      projected.push(block)
      continue
    }

    const agentId = spawnAgentId(block)
    const identity = agentId ?? block.id
    const explicit = explicitSubagents.get(identity)
    if (explicit) consumedSubagents.add(identity)
    const status = explicit?.status ?? waitStatus(block, agentId)
    projected.push({
      id: explicit?.id ?? `subagent-${identity}`,
      anchorBlockId: block.id,
      parentToolUseId: explicit?.parentToolUseId ?? block.parentToolUseId,
      subtaskId: block.subtaskId,
      type: 'subagent',
      toolName: block.toolName,
      agentId: explicit?.agentId ?? agentId,
      agentThreadId: explicit?.agentThreadId ?? agentId,
      agentPath: explicit?.agentPath,
      // Only a runtime interruption is distinct from a tool failure.
      agentStatus:
        explicit?.agentStatus ??
        (status === 'done' ? 'done' : status === 'error' ? undefined : 'running'),
      description: explicit?.description ?? subagentPrompt(block),
      status,
      createdAt: explicit?.createdAt ?? block.createdAt,
      completedAt: explicit?.completedAt ?? (status === 'done' ? block.completedAt : undefined),
      durationMs: explicit?.durationMs,
      title: explicit?.title,
      output: explicit?.output,
      summary: explicit?.summary,
      children: explicit?.children,
    })
  }

  for (const block of explicitSubagents.values()) {
    if (!consumedSubagents.has(subagentIdentity(block))) projected.push(block)
  }
  return projected
}

function normalizedCoordinationToolName(toolName: string): string {
  return toolName.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function subagentIdentity<TFileChanges>(block: WorkbenchSubagentBlock<TFileChanges>): string {
  return block.agentThreadId ?? block.agentId ?? block.id.replace(/^subagent-/, '')
}

function subagentPrompt(block: WorkbenchToolBlock): string | undefined {
  for (const key of ['message', 'prompt', 'task']) {
    const value = block.toolInput?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function findAgentId(value: unknown): string | undefined {
  if (typeof value === 'string') return findAgentId(parseToolResult(value))
  if (!value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const agentId = findAgentId(item)
      if (agentId) return agentId
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  for (const key of ['agent_id', 'agentId', 'thread_id', 'threadId']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  for (const candidate of Object.values(record)) {
    const agentId = findAgentId(candidate)
    if (agentId) return agentId
  }
  return undefined
}

function parseToolResult(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

// Immutable tool blocks are shared by the timeline and sidebar. Keep only the
// small derived value for each block, not a second copy of its parsed output.
function toolResultSelector<T>(read: (output: unknown) => T) {
  const values = new WeakMap<WorkbenchToolBlock, T>()
  return (block: WorkbenchToolBlock) => {
    if (!values.has(block)) values.set(block, read(block.toolOutput))
    return values.get(block)
  }
}

const spawnAgentId = toolResultSelector(findAgentId)
const waitTimedOut = toolResultSelector(value => {
  const output = typeof value === 'string' ? parseToolResult(value) : value
  return (
    !!output && typeof output === 'object' && 'timed_out' in output && output.timed_out === true
  )
})

// A completed wait is only evidence for its own targets. Keep the latest time
// for each outcome so an earlier wait cannot finish a later assignment.
function indexWaitOutcomes(waits: Set<WorkbenchToolBlock>) {
  const done = new Map<string | undefined, number>()
  const failed = new Map<string | undefined, number>()
  for (const wait of waits) {
    if (wait.status !== 'done' && wait.status !== 'error') continue
    if (waitTimedOut(wait)) continue

    const index = wait.status === 'done' ? done : failed
    const targets = wait.toolInput?.targets
    // An untargeted wait applies to the group. An unresolved child has no target yet.
    for (const target of Array.isArray(targets) && targets.length ? targets : [undefined]) {
      index.set(target, Math.max(index.get(target) ?? -Infinity, wait.createdAt))
    }
  }

  return (spawn: WorkbenchToolBlock, agentId: string | undefined): WorkbenchToolBlockStatus => {
    const matches = (index: Map<string | undefined, number>) =>
      (index.get(agentId) ?? -Infinity) >= spawn.createdAt ||
      (index.get(undefined) ?? -Infinity) >= spawn.createdAt
    if (spawn.status === 'error' || matches(failed)) return 'error'
    return matches(done) ? 'done' : 'streaming'
  }
}
