import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { IssueMessageIndex } from '@wegent/collaboration/issue-detail/issueMessageIndex'
import { mergeProjectChatMessages } from './taskAiExecution'

export class TaskActivityMessages extends IssueMessageIndex {
  merge(incoming: ProjectChatMessage[], verifiedSourceIds?: ReadonlySet<string>) {
    // The existing merge operates independently per message ID. Keep its
    // timestamp, terminal-state and viewer-source rules for every entry.
    for (const message of incoming) {
      const previous = this.get(message.messageId)
      this.set(
        previous ? mergeProjectChatMessages([previous], [message], verifiedSourceIds)[0] : message
      )
    }
  }
}
