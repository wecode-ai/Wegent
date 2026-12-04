import { summarizeMessages } from '@/lib/runtimePaneMessageSummary'
import {
  DEBUG_SNAPSHOT_INTERVAL_MS,
  compareMessageStyles,
  summarizeRuntimePaneMemory,
  updateRuntimePaneDebugSnapshot,
} from '@/lib/debugPanel'
import type { PaneSessionFrame } from './workbenchPaneSessionFrame'

export function createPaneSessionDiagnostics() {
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: PaneSessionFrame | undefined
  const clearTimer = () => {
    latest = undefined
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const publishDebugSnapshot = () => {
    timer = undefined
    const frame = latest
    latest = undefined
    if (!frame) return
    const messageSummary = summarizeMessages(frame.messages)
    updateRuntimePaneDebugSnapshot(
      {
        currentRuntimeTask: frame.currentRuntimeTask,
        status: {
          ...frame.paneStatus,
          activeAssistantMessage: frame.paneStatus.activeAssistantMessage
            ? messageSummary.activeAssistantMessage
            : null,
        },
        messageSummary,
        messageStyleComparison: compareMessageStyles(frame.messages),
        memory: summarizeRuntimePaneMemory({
          messages: frame.messages,
          currentRuntimeTask: frame.currentRuntimeTask,
          loadedRanges: frame.loadedTranscriptRanges,
        }),
        queuedMessages: frame.queuedMessages,
        guidanceMessages: frame.guidanceMessages,
        codeCommentContextCount: frame.codeCommentContexts.length,
        inputLength: frame.getInput().length,
        transcript: {
          loading: frame.transcriptLoading,
          hasMoreBefore: frame.transcriptHasMoreBefore,
          loadingMoreBefore: frame.transcriptLoadingMoreBefore,
          beforeCursor: frame.transcriptBeforeCursor,
          turnNavigationCount: frame.turnNavigation.length,
          loadedRanges: frame.loadedTranscriptRanges,
        },
        subagentStatuses: frame.subagentStatuses,
        goal: frame.goal,
        goalDraftActive: frame.goalDraftActive,
      },
      { enabled: frame.debugSnapshotEnabled }
    )
  }
  return {
    observe(frame: PaneSessionFrame) {
      if (!frame.debugSnapshotEnabled) return clearTimer()
      latest = frame
      if (timer === undefined) timer = setTimeout(publishDebugSnapshot, DEBUG_SNAPSHOT_INTERVAL_MS)
    },
    dispose: clearTimer,
  }
}
