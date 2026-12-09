import { createElement, useContext, useMemo, useState } from 'react'
import type { AttachmentImageLightboxProps, AttachmentImageServices } from '@wegent/collaboration'
import type { Attachment } from '@/types/api'
import { readElectronLocalFile } from '@/lib/electron-local-file'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { readWorkspaceFileBytes } from '@/lib/workspace-file-bytes'
import { useAttachmentDownload } from './AttachmentDownloadContext'
import { acquireCachedImagePreview } from './imagePreviewCache'
import { useWorkspaceFileReader } from './WorkspaceFileReaderContext'
import { DesktopImagePreview } from './image-preview/DesktopImagePreview'
import { ImageEditContext } from './image-preview/ImageEditContext'
import { DrawingAttachmentDialog } from './composer/DrawingAttachmentDialog'
import {
  localPathFromMarkdownImageSrc,
  resolveDirectMarkdownImageSrc,
} from './assistantMarkdownLinks'

const failedAttachmentPreviewUrls = new Set<string>()
const resolvedLocalAttachmentPreviewUrls = new Map<string, string>()

function attachmentPreviewIdentity(attachment: Attachment): string {
  const workspaceFile = attachment.workspace_file
  return `${attachment.id}:${attachment.local_preview_url ?? attachment.local_path ?? ''}:${
    workspaceFile
      ? `${workspaceFile.device_id}:${workspaceFile.workspace_path}:${workspaceFile.path}`
      : ''
  }`
}

function workspaceImageCacheKey(attachment: Attachment): string {
  const reference = attachment.workspace_file
  if (!reference) return ''
  return [
    'workspace',
    reference.device_id,
    reference.workspace_path,
    reference.path,
    attachment.mime_type,
    attachment.file_size,
  ].join(':')
}

async function loadElectronLocalImage(
  path: string,
  mimeType: string
): Promise<{ url: string; blob: Blob; release: () => void }> {
  const blob = new Blob([await readElectronLocalFile(path)], { type: mimeType })
  const objectUrl = URL.createObjectURL(blob)
  return {
    url: objectUrl,
    blob,
    release: () => URL.revokeObjectURL(objectUrl),
  }
}

async function loadAttachmentImageUrl(
  attachment: Attachment,
  fetchAttachmentBlob: (attachmentId: number) => Promise<Blob>,
  readWorkspaceFileChunk: ReturnType<typeof useWorkspaceFileReader>
): ReturnType<AttachmentImageServices<Attachment>['load']> {
  const workspaceFile = attachment.workspace_file
  if (workspaceFile) {
    if (!readWorkspaceFileChunk) {
      throw new Error('Workspace file reader is unavailable')
    }
    return acquireCachedImagePreview(workspaceImageCacheKey(attachment), async () => {
      const bytes = await readWorkspaceFileBytes(workspaceFile, readWorkspaceFileChunk)
      return new Blob([bytes], {
        type: attachment.mime_type || 'application/octet-stream',
      })
    })
  }

  const localPreviewUrl = attachment.local_preview_url ?? attachment.local_path
  if (localPreviewUrl) {
    const cachedLocalPreviewUrl = resolvedLocalAttachmentPreviewUrls.get(localPreviewUrl)
    if (cachedLocalPreviewUrl) {
      return { url: cachedLocalPreviewUrl, release: null }
    }

    if (failedAttachmentPreviewUrls.has(localPreviewUrl)) {
      throw new Error('Local attachment preview already failed')
    }

    const localPath = getDownloadableLocalPath(localPreviewUrl)
    if (localPath && isElectronRuntime()) {
      return loadElectronLocalImage(localPath, attachment.mime_type || 'application/octet-stream')
    }
    const resolvedLocalPreviewUrl = resolveDirectMarkdownImageSrc(localPreviewUrl)
    if (!resolvedLocalPreviewUrl) {
      throw new Error('Failed to resolve local attachment preview')
    }
    resolvedLocalAttachmentPreviewUrls.set(localPreviewUrl, resolvedLocalPreviewUrl)
    return { url: resolvedLocalPreviewUrl, release: null }
  }

  const blob = await fetchAttachmentBlob(attachment.id)
  if (!blob.type.startsWith('image/')) {
    throw new Error(`Attachment preview is not an image: ${blob.type || 'unknown'}`)
  }

  const objectUrl = URL.createObjectURL(blob)
  return {
    url: objectUrl,
    blob,
    release: () => URL.revokeObjectURL(objectUrl),
  }
}

function rememberFailedAttachmentPreview(attachment: Attachment) {
  const localPreviewUrl = attachment.local_preview_url ?? attachment.local_path
  if (localPreviewUrl) {
    failedAttachmentPreviewUrls.add(localPreviewUrl)
  }
}

function triggerDownload(url: string, filename: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

async function downloadImage(url: string, filename: string) {
  try {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`Failed to download image: ${response.status}`)
    }

    const blob = await response.blob()
    const objectUrl = URL.createObjectURL(blob)
    triggerDownload(objectUrl, filename)
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0)
  } catch {
    triggerDownload(url, filename)
  }
}

function getDownloadableLocalPath(value?: string): string | null {
  if (!value) return null
  if (/^(asset|blob|data|https?):/i.test(value)) return null

  const localPath = localPathFromMarkdownImageSrc(value)
  if (localPath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(localPath)) {
    return localPath
  }

  return null
}

async function downloadAttachmentImage(attachment: Attachment, imageUrl: string, filename: string) {
  const sourcePath = getDownloadableLocalPath(attachment.local_preview_url ?? attachment.local_path)
  if (sourcePath && isElectronRuntime()) {
    const objectUrl = URL.createObjectURL(
      new Blob([await readElectronLocalFile(sourcePath)], {
        type: attachment.mime_type || 'application/octet-stream',
      })
    )
    triggerDownload(objectUrl, filename)
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0)
    return
  }

  await downloadImage(imageUrl, filename)
}

function AttachmentImageLightbox(props: AttachmentImageLightboxProps<Attachment>) {
  const { id, filename, mime_type } = props.attachment
  const imageEditor = useContext(ImageEditContext)
  const [editingSentDrawing, setEditingSentDrawing] = useState(false)
  const loadFile = async (signal?: AbortSignal) => {
    let blob = props.blob
    if (!blob) {
      if (!props.url) throw new Error('Image preview is unavailable')
      const response = await fetch(props.url, { signal })
      if (!response.ok) throw new Error('Could not load the image')
      blob = await response.blob()
    }
    return new File([blob], props.filename, { type: blob.type || mime_type })
  }
  const saveDrawing = imageEditor?.saveDrawing
  const isDrawing = mime_type === 'image/png' && filename.endsWith('.excalidraw.png')
  const insertDrawing = !props.fromComposer && isDrawing ? imageEditor?.insertDrawing : undefined
  if (
    props.fromComposer &&
    isDrawing &&
    saveDrawing &&
    imageEditor?.hasDraftAttachment?.(id) !== false
  ) {
    return createElement(DrawingAttachmentDialog, {
      key: imageEditor?.scope,
      source: { replaceFilename: filename, loadFile },
      onClose: props.onClose,
      onAttach: async (file, signal) => {
        if (!(await saveDrawing(id, file, signal))) {
          throw new Error('The draft drawing was not replaced')
        }
      },
    })
  }
  if (editingSentDrawing && insertDrawing) {
    return createElement(DrawingAttachmentDialog, {
      key: imageEditor?.scope,
      source: { loadFile },
      onClose: props.onClose,
      onAttach: insertDrawing,
    })
  }
  return createElement(DesktopImagePreview, {
    ...props,
    loadFile,
    onEditDrawing: insertDrawing ? () => setEditingSentDrawing(true) : undefined,
  })
}

export function useAttachmentImageServices() {
  const fetchAttachmentBlob = useAttachmentDownload()
  const readWorkspaceFileChunk = useWorkspaceFileReader()
  const services = useMemo<AttachmentImageServices<Attachment>>(
    () => ({
      identity: attachmentPreviewIdentity,
      load: attachment =>
        loadAttachmentImageUrl(attachment, fetchAttachmentBlob, readWorkspaceFileChunk),
      download: downloadAttachmentImage,
      localPath: attachment =>
        attachment.workspace_file
          ? null
          : (getDownloadableLocalPath(attachment.local_path) ??
            getDownloadableLocalPath(attachment.local_preview_url)),
      onError: rememberFailedAttachmentPreview,
      loadImmediately: isElectronRuntime(),
      renderLightbox: isElectronRuntime()
        ? props =>
            createElement(AttachmentImageLightbox, {
              ...props,
              key: attachmentPreviewIdentity(props.attachment),
            })
        : undefined,
    }),
    [fetchAttachmentBlob, readWorkspaceFileChunk]
  )
  return services
}
