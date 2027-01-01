import {
  coordinationQuestion,
  type IssueCoordination,
  type IssueParticipationViewer,
  type IssueQuestion,
} from '@wegent/collaboration'
import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'

/** Viewer aliases only match discussion recipients. Assigned requests retain their own capabilities. */
export function coordinationTargets(
  coordination: IssueCoordination | null | undefined,
  viewer?: IssueParticipationViewer
) {
  if (viewer == null) return []
  const ids = typeof viewer === 'object' ? viewer : [viewer]
  const pending = [coordination?.pendingReply, ...(coordination?.pendingMemberReplies ?? [])]
  return pending.flatMap(item => {
    if (!item) return []
    const recipient = item.recipients.find(user => ids.some(id => String(id) === String(user.id)))
    return recipient ? [{ item, recipient }] : []
  })
}

export function coordinationQuestions(
  targets: ReturnType<typeof coordinationTargets>,
  threadMessageById: ReadonlyMap<string, ProjectChatMessage>
) {
  const result: IssueQuestion[] = []
  for (const { item, recipient } of targets) {
    const message = threadMessageById.get(item.questionId)
    if (!message?.content) continue
    const question = coordinationQuestion(item, message.content)
    result.push({
      coordination: true,
      id: 'coordination-' + item.questionId,
      source_message_id: item.questionId,
      root_comment_id: item.threadId,
      question: question.question || message.content,
      questions: [{ ...question, header: message.sender.name }],
      recipient_user_id: recipient.id,
      can_reply: true,
      blocks_progress: true,
      created_at: item.waitingSince,
      status: 'pending',
      version: 1,
    })
  }
  return result
}
