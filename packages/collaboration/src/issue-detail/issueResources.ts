import type { SharedWorkspaceAttachmentsApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationAttachment } from '../types'
import { indexIssueAttachments, resolveIssueAttachment } from './resolveIssueAttachment'
import { normalizeAttachmentBlob } from '../files/preview'

export interface IssueResources {
  open?(attachment: CollaborationAttachment): void | Promise<void>
  resolve(href: string, label?: string): Promise<CollaborationAttachment>
  read(href: string, label?: string): Promise<{ attachment: CollaborationAttachment; blob: Blob }>
}

/** Resolve every file reference against one Issue; never read an executor path on the viewer's device. */
export function createIssueResources(
  api: SharedWorkspaceAttachmentsApi,
  issueId: string,
  projectId?: string
): IssueResources {
  let listing: Promise<ReturnType<typeof indexIssueAttachments>> | null = null
  const list = () =>
    (listing ??= api
      .list(issueId)
      .then(indexIssueAttachments)
      .finally(() => {
        listing = null
      }))
  const resolve = (href: string, label?: string) => resolveIssueAttachment(list, href, label)
  return {
    resolve,
    async read(href, label) {
      const attachment = await resolve(href, label)
      const blob = normalizeAttachmentBlob(
        await (projectId
          ? api.read(attachment.id, { projectId, issueId })
          : api.read(attachment.id)),
        attachment.display_name,
        attachment.content_type
      )
      return { attachment, blob }
    },
  }
}
