import type { RequestUserInputPayload } from '@wegent/chat-core/runtime'
import type { RuntimeTaskInteractionStatus } from '@/types/api'

/** Stored as the error and translated when shown, so the notice survives a language change. */
export const PENDING_INPUT_ERROR = 'standIn.native_input_pending'

/**
 * A skipped asynchronous question has no card left here, and the next ordinary message ends the
 * wait for it. Every other pending request still needs its own card first.
 */
export function pendingInputBlocksSend(
  interactionStatus: RuntimeTaskInteractionStatus | null | undefined,
  pendingRequest: RequestUserInputPayload | null | undefined,
  hiddenRequestUserInputIds: ReadonlySet<string>
): boolean {
  if (!interactionStatus) return false
  const skipped =
    interactionStatus === 'awaitingUserReply' &&
    !pendingRequest &&
    hiddenRequestUserInputIds.size > 0
  return !skipped
}
