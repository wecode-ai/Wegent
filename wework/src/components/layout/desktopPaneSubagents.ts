import { getSubagentConversationId } from '@/components/chat/blocks/subagentPresentation'
import type { SubagentBlock } from '@/types/workbench'
import { formatOperationError } from '@/lib/operation-error'
import type { TFunction } from 'i18next'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import type { DesktopPaneWorkspaceState } from './desktopPaneWorkspaceState'

export interface DesktopPaneSubagentInput {
  currentRuntimeTask: RuntimeTaskAddress | null
  selectedSubagent: SubagentBlock | undefined
  loadRuntimeTranscriptForPane: WorkbenchContextValue['loadRuntimeTranscriptForPane']
  tChat: TFunction<'chat'>
}
/** Child-thread history belongs to its exact device, task and read service. */
export function createDesktopPaneSubagents(state: DesktopPaneWorkspaceState) {
  const requested = new Set<string>()
  let input: DesktopPaneSubagentInput | null = null
  let lastAttempt: {
    task: RuntimeTaskAddress
    thread: string
    status: string
    loader: DesktopPaneSubagentInput['loadRuntimeTranscriptForPane']
    tChat: DesktopPaneSubagentInput['tChat']
  } | null = null
  let scope: string | null = null
  let generation = 0
  let previousLoader: DesktopPaneSubagentInput['loadRuntimeTranscriptForPane'] | null = null
  return {
    matchesScope(next: DesktopPaneSubagentInput) {
      return (
        previousLoader === next.loadRuntimeTranscriptForPane &&
        (scope === null ||
          input?.currentRuntimeTask === next.currentRuntimeTask ||
          scope === JSON.stringify(next.currentRuntimeTask))
      )
    },
    reconcile(next: DesktopPaneSubagentInput) {
      input = next
      // No address comparison is needed until a child owns history or a pending read.
      const nextScope = scope === null ? null : JSON.stringify(next.currentRuntimeTask)
      if (scope !== nextScope || previousLoader !== next.loadRuntimeTranscriptForPane) {
        scope = null
        previousLoader = next.loadRuntimeTranscriptForPane
        generation += 1
        requested.clear()
        lastAttempt = null
        if (Object.keys(state.getSnapshot().subagentTranscripts).length)
          state.resetSubagentTranscripts()
      }
      const selected = next.selectedSubagent
      if (!next.currentRuntimeTask || !selected) return
      const { status } = selected
      if (status !== 'done' && status !== 'error') return
      // Only subagents backed by a separate child thread need a transcript fetch.
      // Inline subagents (such as Claude Code or Antigravity) already carry children/output.
      if (!selected.agentThreadId && !selected.agentId) return
      const threadId = getSubagentConversationId(selected)
      if (requested.has(threadId)) return
      if (
        lastAttempt?.task === next.currentRuntimeTask &&
        lastAttempt.thread === threadId &&
        lastAttempt.status === status &&
        lastAttempt.loader === next.loadRuntimeTranscriptForPane &&
        lastAttempt.tChat === next.tChat
      )
        return
      lastAttempt = {
        task: next.currentRuntimeTask,
        thread: threadId,
        status,
        loader: next.loadRuntimeTranscriptForPane,
        tChat: next.tChat,
      }
      scope ??= nextScope ?? JSON.stringify(next.currentRuntimeTask)
      requested.add(threadId)
      const version = generation
      state.setSubagentTranscript(threadId, { loading: true, messages: [], error: null })
      void next
        .loadRuntimeTranscriptForPane(
          { ...next.currentRuntimeTask, threadId },
          { includeFullContent: true, threadOnly: true }
        )
        .then(transcript => {
          if (version !== generation) return
          state.setSubagentTranscript(threadId, {
            loading: false,
            messages: transcript.messages,
            error: null,
          })
        })
        .catch(error => {
          if (version !== generation) return
          requested.delete(threadId)
          state.setSubagentTranscript(threadId, {
            loading: false,
            messages: [],
            error: formatOperationError(
              error,
              (input ?? next).tChat('subagent.history_load_failed')
            ),
          })
        })
    },
    suspend() {
      generation += 1
      requested.clear()
      lastAttempt = null
    },
  }
}
