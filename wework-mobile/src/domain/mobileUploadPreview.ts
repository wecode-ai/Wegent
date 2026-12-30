import type { ImagePickerAsset } from 'expo-image-picker'
import type { Attachment, RuntimeUploadAsset } from '@/types/runtime'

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

export function imageUploadAsset(asset: ImagePickerAsset): RuntimeUploadAsset {
  const mimeType = asset.mimeType || mimeTypeFromName(asset.fileName || '')
  const name = compatibleImageName(asset.fileName || `photo-${Date.now()}.jpg`, mimeType)
  return {
    uri: asset.uri,
    name,
    mimeType,
    size: asset.fileSize,
  }
}

function compatibleImageName(name: string, mimeType: string): string {
  const extension = { 'image/jpeg': 'jpg', 'image/png': 'png' }[mimeType.toLowerCase()]
  if (!extension) return name
  const currentExtension = name.split('.').pop()?.toLowerCase()
  if (currentExtension === extension || (extension === 'jpg' && currentExtension === 'jpeg')) {
    return name
  }
  const base = name.replace(/\.[^./\\]+$/, '') || 'photo'
  return `${base}.${extension}`
}

export function mimeTypeFromName(name: string): string {
  const extension = name.split('.').pop()?.toLowerCase()
  const types: Record<string, string> = {
    csv: 'text/csv',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    gif: 'image/gif',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    md: 'text/markdown',
    pdf: 'application/pdf',
    png: 'image/png',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain',
    webp: 'image/webp',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
  return (extension && types[extension]) || 'application/octet-stream'
}
