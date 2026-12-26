import {
  ZStream,
  Z_NO_FLUSH,
  Z_OK,
  Z_STREAM_END,
  zlibInflate,
  zlibInflateEnd,
  zlibInflateInit2,
} from 'pako'
import type { TranscriptDecoder } from '../modules/wework-transcript'

// In Vitest there is no Expo runtime. Reproduce its asynchronous, bounded output
// contract while native tests exercise the shared zlib implementation directly.
export function createTranscriptDecoder(): TranscriptDecoder {
  const stream = new ZStream()
  zlibInflateInit2(stream, 31)
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  stream.output = new Uint8Array(256 * 1024)
  return {
    async read(payload, final) {
      if (payload !== null) {
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) throw new Error('Invalid base64 transcript')
        stream.input = Buffer.from(payload, 'base64')
        stream.avail_in = stream.input.length
        stream.next_in = 0
      } else await new Promise<void>(resolve => setTimeout(resolve, 0))
      stream.next_out = 0
      stream.avail_out = stream.output.length
      const status = zlibInflate(stream, Z_NO_FLUSH)
      const more = stream.avail_in > 0
      if (status === Z_STREAM_END ? !final || more : status !== Z_OK || (final && !more))
        throw new Error('Corrupted gzip transcript')
      const text = utf8.decode(stream.output.subarray(0, stream.next_out), {
        stream: status !== Z_STREAM_END,
      })
      return { text, more, plain: !/["\\\x00-\x1f]/.test(text) }
    },
    release() {
      zlibInflateEnd(stream)
    },
  }
}
