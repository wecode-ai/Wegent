// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

export interface MarkdownAttachmentRow {
  id: string
  display_name: string
  size_bytes: number
}

const attachmentMarkdownPatterns = [
  /!?\[([^\]\r\n]+)\]\((?:[^()\r\n]|\([^()\r\n]*\))+\)\s*<!--\s*wegent-attachment:([A-Za-z0-9_-]+)\s*-->/g,
  /!?\[([^\]]+)\]\(wegent:\/\/attachments\/([A-Za-z0-9_-]+)\)/g,
]

/** Separate published files from prose on surfaces that render native attachment rows. */
export function issueMarkdownContent(markdown: string) {
  const files = new Map<string, MarkdownAttachmentRow>()
  let body = markdown
  for (const pattern of attachmentMarkdownPatterns) {
    body = body.replace(
      pattern,
      (ref, name: string, id: string, offset: number, source: string) => {
        if (!files.has(id)) files.set(id, { id, display_name: name, size_bytes: 0 })
        const before = source[offset - 1]
        const after = source[offset + ref.length]
        return (before && !/[\r\n]/.test(before)) || (after && !/[\r\n]/.test(after)) ? name : ''
      }
    )
  }
  // A stale marker can remain after an attachment was edited out of the provider's text.
  body = body.replace(/<!--\s*wegent-attachment:[^>]*-->/g, '').trim()
  return { body, files: [...files.values()] }
}

export function markdownAttachmentRows(markdown: string): MarkdownAttachmentRow[] {
  return attachmentMarkdownPatterns.flatMap(pattern =>
    Array.from(markdown.matchAll(pattern), match => ({
      id: match[2],
      display_name: match[1],
      size_bytes: 0,
    }))
  )
}
