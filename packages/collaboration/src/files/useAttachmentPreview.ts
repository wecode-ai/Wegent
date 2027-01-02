import { useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import { attachmentPreviewKind, normalizeAttachmentBlob } from './preview'

// Use the same text preview budget as the mobile file viewer.
const DELIVERY_TEXT_PREVIEW_BYTES = 256 * 1024

/** Shared resource lifetime for browser and desktop attachment viewers. */
export function useAttachmentPreview(
  read: () => Promise<Blob>,
  filename: string,
  contentType?: string | null,
  delivery = false
) {
  const [revision, setRevision] = useState(0)
  const request = useMemo(
    () => ({ read, filename, contentType, revision, delivery }),
    [read, filename, contentType, revision, delivery]
  )
  const resource = useMemo(
    () =>
      createAsyncResource(
        request.filename,
        async signal => {
          const blob = normalizeAttachmentBlob(
            await request.read(),
            request.filename,
            request.contentType
          )
          signal.throwIfAborted()
          const kind = attachmentPreviewKind(request.filename, blob.type)
          const isText = kind === 'text' || kind === 'markdown'
          const truncated = request.delivery && isText && blob.size > DELIVERY_TEXT_PREVIEW_BYTES
          let text: string | undefined
          if (truncated) {
            const prefix = await blob.slice(0, DELIVERY_TEXT_PREVIEW_BYTES).arrayBuffer()
            signal.throwIfAborted()
            // Do not render a replacement character for an incomplete trailing code point.
            text = new TextDecoder().decode(prefix, { stream: true })
          } else if (isText) {
            text = await blob.text()
          }
          signal.throwIfAborted()
          return { request, url: URL.createObjectURL(blob), size: blob.size, kind, text, truncated }
        },
        { release: preview => URL.revokeObjectURL(preview.url) }
      ),
    [request]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const [failure, setFailure] = useState<{ request: typeof request; message?: string } | null>(null)
  const [decoded, setDecoded] = useState<typeof request | null>(null)
  const preview = snapshot.data ?? null
  const failed = failure?.request === request || snapshot.status === 'error'
  const errorMessage =
    failure?.request === request
      ? failure.message
      : snapshot.status === 'error' && snapshot.error instanceof Error
        ? snapshot.error.message
        : undefined
  return {
    preview,
    failed,
    errorMessage,
    loading: !preview || (preview.kind === 'image' && decoded !== request),
    markLoaded: () => setDecoded(request),
    markFailed: (cause?: unknown) =>
      setFailure({ request, message: cause instanceof Error ? cause.message : undefined }),
    retry: () => setRevision(value => value + 1),
  }
}
