import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { publicExecutionReplyText } from '@wegent/collaboration/issue-detail/activityDisplayBody'

export function issueMessageMarkdownForCopy(
  message: Pick<ProjectChatMessage, 'sender' | 'content' | 'status' | 'metadata'>,
  eventOnly = false
): string | null {
  if (eventOnly || message.sender.type !== 'agent') return null
  const markdown = publicExecutionReplyText(message) ?? message.content
  return markdown.trim() ? markdown : null
}

export function issueMessageActionLayout({
  eventOnly,
  isRoot,
  issueTimeline,
  markdown,
}: {
  eventOnly: boolean
  isRoot: boolean
  issueTimeline: boolean
  markdown: string | null
}) {
  return {
    showInlineActions: !eventOnly && (!isRoot || !issueTimeline),
    showInlineCopy: !eventOnly && Boolean(markdown) && (!isRoot || !issueTimeline),
    showInlineChildAction: !eventOnly && !isRoot,
  }
}
