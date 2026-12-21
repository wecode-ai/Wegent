import { projectRuntimePaneTranscript } from '../../../packages/chat-core/src/runtime-transcript-page'
import { projectRuntimeConversationTurns } from '../../../packages/chat-core/src/runtime-turn-projection'
import type { RuntimeTranscriptResponse as CoreTranscript } from '../../../packages/chat-core/src/runtime'
import type { RuntimeTranscriptResponse } from '@/types/runtime'

/** Use the PC cloud-device projection before adapting native presentation. */
export function projectMobileRuntimeTranscript(
  response: CoreTranscript & { taskId: string }
): RuntimeTranscriptResponse {
  if (!Array.isArray(response.turns)) {
    throw new Error('Runtime transcript response is missing canonical turns')
  }
  const page = projectRuntimePaneTranscript(response)
  const superseded = new Set(page.supersededTurnIds)
  const turns = page.turns.filter(turn => turn.id === null || !superseded.has(turn.id))
  const turnById = new Map(turns.map(turn => [turn.id, turn]))
  const messages = page.turns.length ? projectRuntimeConversationTurns(turns) : page.messages
  return {
    ...response,
    messages: messages.map(message => {
      const turn = message.turnId ? turnById.get(message.turnId) : undefined
      const endedAt =
        typeof turn?.completedAt === 'number'
          ? turn.completedAt
          : Date.parse(turn?.completedAt ?? '')
      const durationMs =
        turn?.durationMs ??
        (turn?.startedAt !== undefined && endedAt >= turn.startedAt
          ? endedAt - turn.startedAt
          : undefined)
      return {
        ...message,
        blocks: message.blocks?.map(block => ({ ...block })),
        runtimeItems: message.runtimeDisplayItems,
        completedAt: turn?.completedAt ?? message.completedAt,
        durationMs,
      }
    }),
  }
}
