import { classifyMarkdownLink, getMarkdownAttachmentId } from '../markdown/assistantMarkdownLinks'
import type { CollaborationAttachment } from '../types'

type Index = Map<string, CollaborationAttachment | null>

export function indexIssueAttachments(rows: CollaborationAttachment[]) {
  const ids: Index = new Map()
  const names: Index = new Map()
  for (const row of rows) {
    ids.set(row.id, ids.has(row.id) ? null : row)
    names.set(row.display_name, names.has(row.display_name) ? null : row)
  }
  return { ids, names }
}

// File paths in Issue content identify published resources, never a viewer's workspace.
export async function resolveIssueAttachment(
  list: () => Promise<ReturnType<typeof indexIssueAttachments>>,
  href: string,
  label?: string
) {
  const id = getMarkdownAttachmentId(href)
  const target = classifyMarkdownLink(href)
  if (!id && (target.kind !== 'file' || target.isDirectory))
    throw new Error('Not an Issue file reference')
  const { ids, names } = await list()
  if (id) {
    const result = ids.get(id)
    if (result) return result
  } else if (target.kind === 'file') {
    const basename = target.path.replace(/\\/g, '/').split('/').pop()
    const a = label === undefined ? undefined : names.get(label)
    const b = basename === undefined ? undefined : names.get(basename)
    const match = a ?? b
    if (match && a !== null && b !== null && (!a || !b || a === b)) return match
  }
  throw new Error('Issue attachment is missing or ambiguous')
}
