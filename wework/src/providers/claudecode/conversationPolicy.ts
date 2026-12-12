import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'
import type { RuntimeMessageEditPolicy, RuntimeProviderConversationPolicy } from '../contracts'
import { createDefaultConversationPolicy } from '../defaults'

interface ClaudeNativeSessionHandle {
  runtimeTaskId?: string
  lastUserInput?: {
    turnId?: string
  }
}

export const claudeCodeConversationPolicy: RuntimeProviderConversationPolicy =
  createDefaultConversationPolicy({
    compactMode: 'slash_command',
    preparesRollbackPayload: true,
    resumesGoalWithContinuationMessage: true,
    optimisticReplaceOnMessageEdit: false,

    resolveMessageEditPolicy(
      task: RuntimeTaskAddress,
      summary: RuntimeTaskSummary | null
    ): RuntimeMessageEditPolicy {
      const nativeSession = summary?.runtimeHandle?.executorSession as
        | ClaudeNativeSessionHandle
        | undefined
      const turnId =
        nativeSession?.runtimeTaskId === task.taskId
          ? nativeSession.lastUserInput?.turnId
          : undefined
      return turnId ? { kind: 'turn', turnId } : { kind: 'none' }
    },

    shouldRefreshTranscriptAfterTurn(
      turnId: string,
      outcome: 'succeeded' | 'failed' | 'cancelled'
    ): boolean {
      return outcome === 'succeeded' && turnId.startsWith('edit:')
    },
  })
