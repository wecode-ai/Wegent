import type { ProjectChatMessage } from "@wegent/chat-core";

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
