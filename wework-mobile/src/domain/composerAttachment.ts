import type { Attachment, RuntimeAttachment, RuntimeUploadAsset } from '@/types/runtime'

type DraftAttachment = Attachment & { previewUri?: string }

export function composerAttachment(
  upload: RuntimeAttachment,
  asset: RuntimeUploadAsset
): DraftAttachment {
  const filename = asset.name || upload.filename
  return {
    id: upload.id,
    filename,
    file_size: upload.fileSize,
    mime_type: upload.mimeType,
    status: 'ready',
    file_extension: /\.[^.]+$/.exec(filename)?.[0] ?? '',
    created_at: new Date().toISOString(),
    ...(upload.localPath ? { local_path: upload.localPath } : {}),
    ...(upload.workspaceFile ? { workspace_file: upload.workspaceFile } : {}),
    ...(asset.mimeType.startsWith('image/')
      ? { previewUri: asset.uri, local_preview_url: asset.uri }
      : {}),
  }
}

export function appendComposerAttachments(
  current: DraftAttachment[],
  uploaded: RuntimeAttachment[],
  assets: RuntimeUploadAsset[]
) {
  const ids = new Set(current.map(item => item.id))
  const additions: DraftAttachment[] = []
  for (const [index, upload] of uploaded.entries()) {
    if (ids.has(upload.id)) continue
    ids.add(upload.id)
    additions.push(composerAttachment(upload, assets[index]!))
  }
  return additions.length ? [...current, ...additions] : current
}
