import type {
  WorkspacePreviewReader,
  WorkspaceFileChunkResponse,
  WorkspaceTextFileResponse,
} from '@/types/workspace-files'
import { browserPreview } from './browserPreview'
import { isHtmlFile, mimeTypeForFileName } from './workspaceFileTypes'

export interface PreviewStream {
  url: string
  size: number
  blob?: Blob
  readRange?: (start: number, end: number, signal: AbortSignal) => Promise<ArrayBuffer>
  close(): void
}
declare global {
  interface Window {
    weworkPreview?: {
      open(
        input: {
          path?: string
          size?: number
          type: string
          modifiedAt?: string | null
        },
        progress?: (value: number) => void,
        read?: (offset: number) => Promise<string>,
        failed?: () => void
      ): Promise<PreviewStream>
    }
  }
}

export interface WorkspacePreviewSource {
  path: string
  name: string
  type: string
  traceId: string
  nonAsciiPrefix: boolean
  open(
    signal: AbortSignal,
    paged: boolean,
    progress?: (value: number) => void,
    failed?: () => void
  ): Promise<PreviewStream>
}

export function workspacePreviewSource(
  reader: WorkspacePreviewReader,
  entry: { name: string; path: string },
  traceId: string,
  text?: WorkspaceTextFileResponse,
  initial?: WorkspaceFileChunkResponse
): WorkspacePreviewSource {
  const { path, name } = entry
  const type = isHtmlFile(name) ? 'text/html' : mimeTypeForFileName(name)
  return {
    path,
    name,
    type,
    traceId,
    nonAsciiPrefix: /[\u0080-\uffff]/.test(text?.content ?? ''),
    async open(signal, paged, progress, failed) {
      signal.throwIfAborted()
      const native = window.weworkPreview
      if (reader.local && native)
        return native.open(
          { path, type, size: text?.size, modifiedAt: text?.modifiedAt },
          progress,
          undefined,
          failed
        )
      const chunkAt = reader.readChunk
      let first = initial ?? (text ? undefined : await chunkAt(0))
      signal.throwIfAborted()
      const { size, modifiedAt } = text ?? first!
      const read = async (offset: number) => {
        signal.throwIfAborted()
        const chunk = offset === 0 && first ? first : await chunkAt(offset)
        first = undefined
        if (chunk.size !== size || chunk.modifiedAt !== modifiedAt || chunk.offset !== offset)
          throw new Error('Workspace file changed')
        return chunk.contentBase64
      }
      if (native) return native.open({ size, type }, progress, read, failed)
      return browserPreview(size, type, read, paged, signal, progress)
    },
  }
}
