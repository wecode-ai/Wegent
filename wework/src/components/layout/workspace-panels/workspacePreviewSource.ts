import type {
  WorkspacePreviewReader,
  WorkspaceFileChunkResponse,
  WorkspaceTextFileResponse,
} from '@/types/workspace-files'
import { previewEncoding } from './previewTextPage'
import { isHtmlFile, mimeTypeForFileName } from './workspaceFileTypes'

export interface PreviewStream {
  url: string
  size: number
  close(): void
}
declare global {
  interface Window {
    weworkPreview: {
      open(
        input: {
          path?: string
          size?: number
          type: string
          encoding: string
          modifiedAt?: string | null
        },
        progress?: (value: number) => void,
        read?: (offset: number) => Promise<string>
      ): Promise<PreviewStream>
    }
  }
}

export interface WorkspacePreviewSource {
  path: string
  name: string
  type: string
  traceId: string
  encoding: string
  open(signal: AbortSignal, progress?: (value: number) => void): Promise<PreviewStream>
}

export function workspacePreviewSource(
  reader: WorkspacePreviewReader,
  entry: { name: string; path: string },
  traceId: string,
  text?: WorkspaceTextFileResponse,
  initial?: WorkspaceFileChunkResponse
): WorkspacePreviewSource {
  const { path, name } = entry
  const encoding = text ? previewEncoding(text.content) : 'utf-8'
  const type = isHtmlFile(name) ? 'text/html' : mimeTypeForFileName(name)
  return {
    path,
    name,
    type,
    traceId,
    encoding,
    async open(signal, progress) {
      signal.throwIfAborted()
      if (reader.local)
        return window.weworkPreview.open(
          {
            path,
            type,
            encoding,
            size: text?.size,
            modifiedAt: text?.modifiedAt,
          },
          progress
        )
      const chunkAt = reader.readChunk
      let first = initial ?? (text ? undefined : await chunkAt(0))
      signal.throwIfAborted()
      const { size, modifiedAt } = text ?? first!
      return window.weworkPreview.open({ size, type, encoding }, progress, async offset => {
        signal.throwIfAborted()
        const chunk = offset === 0 && first ? first : await chunkAt(offset)
        first = undefined
        if (chunk.size !== size || chunk.modifiedAt !== modifiedAt || chunk.offset !== offset)
          throw new Error('Workspace file changed')
        return chunk.contentBase64
      })
    },
  }
}
