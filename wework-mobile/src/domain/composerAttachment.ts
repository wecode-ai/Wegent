import type { Attachment, RuntimeAttachment, RuntimeUploadAsset } from '@/types/runtime'

// Only the native picker can supply a phone URI. Transcript metadata can come from another device.
const pickedImages = new WeakSet<Attachment>()

export function composerAttachment(
  upload: RuntimeAttachment,
  asset: RuntimeUploadAsset
): Attachment {
  const filename = asset.name || upload.filename
  const attachment: Attachment = {
    id: upload.id,
    filename,
    file_size: upload.fileSize,
    mime_type: upload.mimeType,
    status: 'ready',
    file_extension: /\.[^.]+$/.exec(filename)?.[0] ?? '',
    created_at: new Date().toISOString(),
    ...(upload.localPath ? { local_path: upload.localPath } : {}),
    ...(upload.workspaceFile ? { workspace_file: upload.workspaceFile } : {}),
  }
  if (asset.mimeType.startsWith('image/')) {
    attachment.local_preview_url = asset.uri
    pickedImages.add(attachment)
  }
  return attachment
}

export function pickedImageUri(attachment: Attachment) {
  return pickedImages.has(attachment) ? attachment.local_preview_url : undefined
}
