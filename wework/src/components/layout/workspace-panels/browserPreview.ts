import { decodeBase64Chunk } from '@/lib/workspace-file-bytes'
import type { PreviewStream } from './workspacePreviewSource'

// Browsers have no Electron protocol handler. Text uses the same byte ranges,
// while native URL consumers need an object URL backed by a browser Blob.
export async function browserPreview(
  size: number,
  type: string,
  read: (offset: number) => Promise<string>,
  paged: boolean,
  signal: AbortSignal,
  progress?: (percent: number) => void
): Promise<PreviewStream> {
  function range(start: number, end: number, abort: AbortSignal) {
    let offset = start
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(controller) {
        abort.throwIfAborted()
        if (offset === end) return controller.close()
        const chunk = await read(offset)
        abort.throwIfAborted()
        const bytes = decodeBase64Chunk(chunk)
        if (!bytes.length || offset + bytes.length > size)
          throw new Error('Invalid workspace chunk')
        const part = bytes.subarray(0, end - offset)
        offset += part.length
        controller.enqueue(part)
        progress?.(Math.floor((offset * 100) / size))
      },
    })
  }
  if (paged)
    return {
      size,
      url: '',
      close() {},
      readRange: (start, end, abort) => new Response(range(start, end, abort)).arrayBuffer(),
    }
  const blob = await new Response(range(0, size, signal), {
    headers: { 'Content-Type': type },
  }).blob()
  signal.throwIfAborted()
  const url = URL.createObjectURL(blob)
  return { url, size, blob, close: () => URL.revokeObjectURL(url) }
}
