import { useMemo } from 'react'
import { AttachmentImageView } from '@wegent/collaboration'
import type { MarkdownServices } from '@wegent/collaboration/markdown'
import { splitAbsoluteWorkspaceFilePath } from '@wegent/chat-core/workspace-file-contract'
import { mimeTypeForFileName } from '@wegent/chat-core/workspace-file-types'
import { localMarkdownImagePath } from '@wegent/collaboration/markdown/assistantMarkdownLinks'
import type { Attachment } from '@/types/api'
import { useAttachmentImageServices } from './useAttachmentImageServices'

export interface MarkdownImageTarget {
  deviceId: string
  workspacePath: string
}

type ImageProps = Parameters<NonNullable<MarkdownServices['renderMarkdownImage']>>[0]

export function DesktopMarkdownImage({
  target,
  ...image
}: ImageProps & { target?: MarkdownImageTarget | null }) {
  const services = useAttachmentImageServices()
  const source = useMemo<{ attachment: Attachment; filename: string } | null>(() => {
    const path = localMarkdownImagePath(image.src)
    if (!path) return null
    try {
      const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(path)
      return {
        filename: fileName,
        attachment: {
          id: 0,
          filename: image.title?.trim() ? image.title : image.alt?.trim() ? image.alt : fileName,
          file_size: 0,
          mime_type: mimeTypeForFileName(fileName),
          file_extension: fileName.split('.').pop() ?? '',
          status: 'ready',
          created_at: '',
          ...(target
            ? {
                workspace_file: {
                  device_id: target.deviceId,
                  workspace_path: parentPath,
                  path: fileName,
                },
              }
            : { local_path: path }),
        },
      }
    } catch {
      return null
    }
  }, [image.src, image.alt, image.title, target])
  return (
    <span data-source-line={image.sourceLine} className="block max-w-full">
      {source ? (
        <AttachmentImageView
          services={services}
          attachment={source.attachment}
          resolveDownloadFilename={() => source.filename}
          buttonTestId="assistant-markdown-image-open"
          imageTestId="assistant-markdown-image"
          loadingTestId="assistant-markdown-image-loading"
          errorTestId="assistant-markdown-image-error"
          imageClassName="my-2 block max-h-[360px] max-w-full rounded-xl border border-border bg-base object-contain"
          placeholderClassName="my-2 flex h-20 w-32 max-w-full items-center justify-center rounded-xl border border-border bg-surface text-text-muted"
          buttonClassName="block min-h-11 min-w-11 max-w-full cursor-zoom-in p-0 text-left md:min-h-0 md:min-w-0"
        />
      ) : (
        <span role="alert" data-testid="assistant-markdown-image-error">
          {image.alt || image.src}
        </span>
      )}
    </span>
  )
}
