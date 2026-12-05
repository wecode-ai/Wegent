import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'

export function issueMessageMarkdownForCopy(
  message: Pick<ProjectChatMessage, 'sender' | 'content'>,
  eventOnly = false
): string | null {
  if (eventOnly || message.sender.type !== 'agent') return null
  return message.content.trim() ? message.content : null
}
