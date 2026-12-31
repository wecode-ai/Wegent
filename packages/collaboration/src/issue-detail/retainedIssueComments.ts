import {
  createIssueCommentAttachmentSelection,
  type IssueCommentAttachmentSelection,
} from './issueCommentAttachmentSelection'
import { createWebCommentDraft } from './webCommentDraft'

interface RetainedIssueComment {
  draft: ReturnType<typeof createWebCommentDraft>
  selection: IssueCommentAttachmentSelection
}

const comments = new Map<string, RetainedIssueComment>()

/** Unsent comments stay in memory for this app session and are never written to disk. */
export function retainedIssueComment(scope: string): RetainedIssueComment {
  const existing = comments.get(scope)
  if (existing) return existing
  const draft = createWebCommentDraft({ retained: true })
  const selection = createIssueCommentAttachmentSelection({ retained: true })
  let subscribers = 0
  const comment: RetainedIssueComment = {
    selection,
    draft: {
      ...draft,
      subscribe(listener) {
        comments.set(scope, comment)
        const unsubscribe = draft.subscribe(listener)
        let subscribed = true
        subscribers++
        return () => {
          if (!subscribed) return
          subscribed = false
          unsubscribe()
          // The same Issue can be open in two places. The last one to leave drops an empty entry.
          if (--subscribers) return
          const { draft: text, sending } = draft.getSnapshot()
          const { attachments, uploadingFiles } = selection.getSnapshot()
          if (!text && !sending && !attachments.length && !uploadingFiles.size)
            comments.delete(scope)
        }
      },
    },
  }
  comments.set(scope, comment)
  return comment
}
