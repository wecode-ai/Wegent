import type { Attachment } from '@/types/runtime'

// Only objects created by the picker can refer to a phone file. Never trust a URI from history.
const previews = new WeakMap<Attachment, string>()

export function submittedAttachment({
  previewUri,
  ...attachment
}: Attachment & { previewUri?: string }) {
  if (previewUri && /^(?:file:\/\/\/|content:\/\/[^/])/i.test(previewUri))
    previews.set(attachment, previewUri)
  return attachment
}

export function uploadedImagePreview(attachment: Attachment) {
  return previews.get(attachment)
}

// Hydration already selects a single task and thread. Rebind only the same user's
// message and server attachment, without trusting any preview field in the reply.
export function rebindUploadPreviews(previous: readonly Attachment[], incoming: Attachment[]) {
  const picked = new Map<number, Attachment>()
  for (const item of previous) if (item.id > 0 && previews.has(item)) picked.set(item.id, item)
  if (!picked.size) return incoming
  return incoming.map(item => {
    const source = picked.get(item.id)
    if (
      !source ||
      source === item ||
      item.workspace_file ||
      source.workspace_file ||
      source.file_size !== item.file_size ||
      source.filename !== item.filename ||
      source.mime_type !== item.mime_type
    )
      return item
    const rebound = { ...item }
    previews.set(rebound, previews.get(source)!)
    return rebound
  })
}
