import type { GeneratedImageArtifact } from '@wegent/chat-core/generated-images'
import { splitAbsoluteWorkspaceFilePath } from '@wegent/chat-core/workspace-file-contract'
import { mimeTypeForFileName } from '@wegent/chat-core/workspace-file-types'
import {
  getMarkdownAttachmentId,
  localMarkdownImagePath,
} from '@wegent/collaboration/markdown/assistantMarkdownLinks'

export interface MarkdownImageTarget {
  deviceId: string
  workspacePath: string
}

export function desktopMarkdownImageSource(
  image: { src: string; alt?: string; title?: string },
  target?: MarkdownImageTarget | null
): { artifact: GeneratedImageArtifact; filename: string } | null {
  if (getMarkdownAttachmentId(image.src) !== null) return null
  const path = localMarkdownImagePath(image.src)
  if (!path) return null
  try {
    const { parentPath, fileName } = splitAbsoluteWorkspaceFilePath(path)
    const mimeType = mimeTypeForFileName(fileName)
    if (!mimeType.startsWith('image/')) return null
    const absolutePath = `${parentPath.endsWith('/') ? parentPath : `${parentPath}/`}${fileName}`
    // Encode path segments once, preserving literal percent signs and POSIX backslashes.
    const encodedPath = absolutePath.split('/').map(encodeURIComponent).join('/')
    const artifact: GeneratedImageArtifact = {
      id: `markdown-image:${target?.deviceId ?? 'local'}:${absolutePath}`,
      alt: image.title?.trim() ? image.title : image.alt?.trim() ? image.alt : fileName,
      size: 0,
      mimeType,
      fileExtension: fileName.split('.').pop() ?? '',
      ...(target
        ? {
            workspaceFile: {
              device_id: target.deviceId,
              workspace_path: parentPath,
              path: fileName,
            },
          }
        : { src: `file://${encodedPath.startsWith('/') ? '' : '/'}${encodedPath}` }),
    }
    return { artifact, filename: fileName }
  } catch {
    return null
  }
}

export function resolveDesktopMarkdownImageArtifact(
  image: { src: string; alt?: string; title?: string },
  target?: MarkdownImageTarget | null
): GeneratedImageArtifact | null {
  return desktopMarkdownImageSource(image, target)?.artifact ?? null
}
