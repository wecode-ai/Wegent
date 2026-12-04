import { summarizeMessages } from '@/lib/runtimePaneMessageSummary'
import {
  type RuntimePaneDebugSnapshotInput,
  compareMessageStyles,
  recordRuntimePaneLifecycleTransition,
  registerRuntimePaneDebugSnapshotProvider,
  summarizeRuntimePaneMemory,
  unregisterRuntimePaneDebugSnapshotProvider,
} from '@/lib/debugPanel'
import type { PaneSessionFrame } from './workbenchPaneSessionFrame'

function lifecycleTransitionKey(frame: PaneSessionFrame): string {
  const last = frame.messages.at(-1)
  return [
    frame.currentRuntimeTask?.deviceId ?? '',
    frame.currentRuntimeTask?.taskId ?? '',
    frame.paneStatus.isAssistantStreaming ? '1' : '0',
    frame.paneStatus.isWaitingForAssistantIndicator ? '1' : '0',
    frame.paneStatus.isBusy ? '1' : '0',
    String(frame.messages.length),
    last?.id ?? '',
    last?.status ?? '',
  ].join('|')
}

export function createPaneSessionDiagnostics() {
  let latest: PaneSessionFrame | undefined
  let lastTransitionKey = ''

  const provideSnapshot = (): RuntimePaneDebugSnapshotInput | null => {
    const frame = latest
    if (!frame || !frame.debugSnapshotEnabled) return null
    return {
      currentRuntimeTask: frame.currentRuntimeTask,
      status: frame.paneStatus,
      messageSummary: summarizeMessages(frame.messages),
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
    }
  }

  const clear = () => {
    unregisterRuntimePaneDebugSnapshotProvider(provideSnapshot)
    latest = undefined
    lastTransitionKey = ''
  }

  return {
    observe(frame: PaneSessionFrame) {
      if (!frame.debugSnapshotEnabled) return clear()
      latest = frame
      registerRuntimePaneDebugSnapshotProvider(provideSnapshot)
      const transitionKey = lifecycleTransitionKey(frame)
      if (transitionKey !== lastTransitionKey) {
        lastTransitionKey = transitionKey
        recordRuntimePaneLifecycleTransition(
          frame.currentRuntimeTask,
          frame.paneStatus,
          frame.messages
        )
      }
    },
    dispose: clear,
  }
}
