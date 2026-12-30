import { commandExecutionPayload } from '@wegent/chat-core/command-execution'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useMemo, useSyncExternalStore } from 'react'
import type { ToolBlock, WorkbenchMessage } from '@/types/workbench'
import type { WorkbenchPaneSession } from './useWorkbenchPaneSession'
import type { RightWorkspaceBackgroundTerminalTab } from './workspace-panels/RightWorkspacePanel'

export interface BackgroundTerminal {
  id: string
  tabId: RightWorkspaceBackgroundTerminalTab
  command: string
  cwd: string
  block: ToolBlock
  running: boolean
  background: boolean
}

/** A command can resume in the foreground while its terminal tab is still open. */
export function useTerminalMessages(
  { messages, transcript }: Pick<WorkbenchPaneSession, 'messages' | 'transcript'>,
  tabs: readonly string[]
) {
  const open = useMemo(() => tabs.some(tab => tab.startsWith('background-terminal:')), [tabs])
  return useSyncExternalStore(
    open ? transcript.subscribe : subscribeIdleResource,
    open ? transcript.getTerminalMessages : () => messages
  )
}

export function conversationTerminals(
  messages: WorkbenchMessage[],
  taskId: string,
  openTabs: readonly string[]
): BackgroundTerminal[] {
  const tabPrefix = 'background-terminal:' + encodeURIComponent(taskId) + ':'
  const openTerminalTabs = new Set(openTabs.filter(tab => tab.startsWith(tabPrefix)))
  const terminals = new Map<string, BackgroundTerminal | null>()
  const activeTurnIds = new Set(
    messages
      .filter(message => ['pending', 'streaming'].includes(message.runtimeStatus ?? message.status))
      .map(message => message.turnId ?? message.subtaskId)
      .filter((id): id is string => Boolean(id))
  )
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      const payload = commandExecutionPayload(block)
      if (block.type !== 'tool' || !payload || block.parentToolUseId) continue
      const running =
        block.status !== 'done' && block.status !== 'error' && payload.status === 'inProgress'
      const background =
        running &&
        !activeTurnIds.has(message.turnId ?? message.subtaskId ?? block.subtaskId) &&
        !['pending', 'streaming'].includes(message.runtimeStatus ?? message.status ?? '')
      // Keep the original order when repeated native blocks change visibility.
      if (!background && !openTerminalTabs.size) {
        terminals.set(block.id, null)
        continue
      }
      const tabId = (tabPrefix +
        encodeURIComponent(block.id)) as RightWorkspaceBackgroundTerminalTab
      if (!background && !openTerminalTabs.has(tabId)) {
        terminals.set(block.id, null)
        continue
      }
      const command = block.toolInput?.command ?? block.toolInput?.cmd
      terminals.set(block.id, {
        id: block.id,
        tabId,
        command: typeof command === 'string' ? command : '',
        cwd: typeof block.toolInput?.cwd === 'string' ? block.toolInput.cwd : '',
        block,
        running,
        background,
      })
    }
  }
  return [...terminals.values()].filter(terminal => terminal !== null)
}
