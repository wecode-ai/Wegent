import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'

export function issueMessageMarkdownForCopy(
  message: Pick<ProjectChatMessage, 'sender' | 'content'>,
  eventOnly = false
): string | null {
  if (eventOnly || message.sender.type !== 'agent') return null
  return message.content.trim() ? message.content : null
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
