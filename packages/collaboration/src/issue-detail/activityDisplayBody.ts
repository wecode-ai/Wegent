import type { ProjectChatMessage } from "@wegent/chat-core";
import { isMissingAuthenticationError } from '@wegent/chat-core/chat-error'
import type { CollaborationTranslate } from '../i18n'

export function executionErrorText(
  error: string | null | undefined,
  translate?: CollaborationTranslate
): string {
  if (!error || !translate || !isMissingAuthenticationError(error)) return error ?? ''
  return [
    translate('conversation.assistant_error.types.authentication_expired.title'),
    translate('conversation.assistant_error.types.authentication_expired.description'),
  ].join('\n')
}

export function activityDisplayBody(body: string, fallback: string): string {
  return body || fallback;
}

export function publicExecutionReplyText(
  message: Pick<ProjectChatMessage, "sender" | "status" | "metadata">,
): string | undefined {
  const reply = message.metadata.public_execution_reply;
  if (
    message.sender.type === "agent" &&
    message.status === "completed" &&
    typeof reply === "string"
  ) {
    return reply;
  }
}
