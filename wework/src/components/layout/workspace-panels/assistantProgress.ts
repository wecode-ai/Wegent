import type { RuntimePaneMessageAction } from '@/features/workbench/runtimePaneMessages'
import type { ProcessingBlock, RuntimeConversationTurn, ToolBlock } from '@/types/workbench'
import {
  assistantTextRepresentationContent,
  hasVisibleAssistantText,
} from '@wegent/chat-core/runtime-conversation-turns'
import {
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
} from '@wegent/chat-core/runtime-user-input'
import type { AssistantActivity } from '@wegent/collaboration/conversation'
import { getToolActivityKind } from '@wegent/collaboration/conversation/blocks/toolBlockActivity'
import {
  getInputField,
  isCommandToolName,
  matchesToolName,
} from '@wegent/collaboration/conversation/blocks/toolBlockKinds'

const PROGRESS_LIFETIME_MS = 6000
const MAX_PROGRESS_COMMAND_CHARS = 16_384
const DELEGATE_TOOLS = new Set(['delegate_role_task', 'spawn_agent', 'spawnagent'])
const WAIT_TOOLS = new Set(['wait', 'wait_agent', 'waitagent', 'sleep'])
const LOOKUP_TOOLS = new Set(['list_delegate_roles', 'list_role_tasks'])
const READ_TOOLS = new Set(['read_task', 'read_source'])

function blockActivity(block: ProcessingBlock): AssistantActivity {
  if (block.status === 'error') return 'thinking'
  if (block.type === 'subagent') {
    return block.agentStatus === 'running' ? 'delegate' : 'thinking'
  }
  if (block.type !== 'tool') return 'thinking'
  if (matchesToolName(block.toolName, DELEGATE_TOOLS)) {
    // The dispatch call can finish while the delegated work is still running.
    return block.status === 'done' ? 'wait' : 'delegate'
  }
  if (matchesToolName(block.toolName, WAIT_TOOLS)) return 'wait'
  if (matchesToolName(block.toolName, LOOKUP_TOOLS)) return 'search'
  if (matchesToolName(block.toolName, READ_TOOLS)) return 'read'
  // Avoid parsing uncached, oversized shell scripts on the streaming path.
  const command = getInputField(block, 'command', 'cmd', 'commandLine')
  if (command && command.length > MAX_PROGRESS_COMMAND_CHARS && isCommandToolName(block.toolName))
    return 'thinking'
  const kind = getToolActivityKind(block)
  if (kind === 'file') return 'read'
  if (kind === 'search') return 'search'
  return 'thinking'
}

interface ProgressSnapshot {
  turnId: string
  activity: AssistantActivity
}

/** Only live activity in the active turn can renew the indicator. History has no action. */
function liveActivity(
  previous: RuntimeConversationTurn | undefined,
  turn: RuntimeConversationTurn,
  current: ProgressSnapshot | null,
  action: RuntimePaneMessageAction | undefined,
  coalesced: boolean
): AssistantActivity | ProcessingBlock | 'retain' | null {
  if (turn.status !== 'streaming' && turn.status !== 'pending') return null
  const tail = turn.items.at(-1)
  if (tail?.type === 'block' && isPendingRequestUserInputBlock(tail.block)) return null
  const before = previous?.items.at(-1)
  const sameTurn = previous?.id === turn.id
  const live = coalesced || (action && 'subtaskId' in action && action.subtaskId === turn.id)
  if (!tail || tail.type === 'user_message') {
    if (
      live &&
      (action?.type === 'assistant_started' ||
        action?.type === 'assistant_bound' ||
        action?.type === 'user_added')
    )
      return 'thinking'
    // Hydration can replace the optimistic user item without starting a new turn.
    return sameTurn && (!before || before.type === 'user_message') ? 'retain' : null
  }
  if (sameTurn && tail === before) {
    // Later reasoning can update an earlier item behind an unchanged acknowledgement.
    if (
      (coalesced || (live && action?.type === 'assistant_chunk' && action.reasoningChunk)) &&
      turn.streamingThinkingContent &&
      turn.streamingThinkingContent !== previous.streamingThinkingContent
    )
      return 'thinking'
    return 'retain'
  }
  if (assistantTextRepresentationContent(tail) !== undefined) {
    return current?.turnId === turn.id && !hasVisibleAssistantText(tail) ? 'retain' : null
  }

  const retained = sameTurn && before?.id === tail.id ? 'retain' : null
  if (!live) return retained
  if (
    !coalesced &&
    action?.type !== 'assistant_chunk' &&
    !(action?.type === 'block_created' && action.block.id === tail.id) &&
    !(action?.type === 'block_updated' && action.blockId === tail.id)
  )
    return retained
  if (tail.type !== 'block') return 'thinking'
  // Recording an answer does not itself signal new model activity.
  return isRequestUserInputBlock(tail.block) ? null : tail.block
}

type ToolActivity = Pick<ToolBlock, 'id' | 'toolName' | 'toolInput' | 'status'> & {
  activity: AssistantActivity
}

export type AssistantProgress = ReturnType<typeof createAssistantProgress>

/** One conversation owns one timer. Renewals move the deadline without waking the transcript. */
export function createAssistantProgress() {
  let current: ProgressSnapshot | null = null
  let tool: ToolActivity | undefined
  let deadline: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()

  // Reasoning can change the displayed icon between output deltas from the same tool.
  function classify(block: ProcessingBlock): AssistantActivity {
    if (block.type !== 'tool') return blockActivity(block)
    const { id, toolName, toolInput, status } = block
    if (
      tool?.id === id &&
      tool.toolName === toolName &&
      tool.toolInput === toolInput &&
      tool.status === status
    )
      return tool.activity
    const activity = blockActivity(block)
    tool = { id, toolName, toolInput, status, activity }
    return activity
  }

  function publish(next: ProgressSnapshot | null) {
    if (current === next) return
    current = next
    for (const listener of listeners) listener()
  }
  function cancelTimer() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  function clear() {
    tool = undefined
    deadline = undefined
    cancelTimer()
    publish(null)
  }
  function checkDeadline() {
    timer = undefined
    if (deadline === undefined) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) clear()
    else timer = setTimeout(checkDeadline, remaining)
  }
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) checkDeadline()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) cancelTimer()
      }
    },
    clear,
    update(
      previous: RuntimeConversationTurn | undefined,
      turn: RuntimeConversationTurn | undefined,
      action: RuntimePaneMessageAction | undefined,
      coalesced: boolean
    ) {
      if (!turn?.id || document.hidden) return clear()
      const signal = liveActivity(previous, turn, current, action, coalesced)
      if (signal === null) return clear()
      if (signal === 'retain') return
      const activity = typeof signal === 'string' ? signal : classify(signal)
      deadline = Date.now() + PROGRESS_LIFETIME_MS
      if (current?.turnId !== turn.id || current.activity !== activity)
        publish({ turnId: turn.id, activity })
      if (timer === undefined && listeners.size) checkDeadline()
    },
  }
}
