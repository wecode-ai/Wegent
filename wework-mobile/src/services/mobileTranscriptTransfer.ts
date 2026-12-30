import { base64 } from '@scure/base'
import {
  PackedTranscriptJson,
  readRuntimeTranscript,
  type RuntimeTranscriptDecoder,
} from '../../../packages/chat-core/src/runtime-transcript-transport'
import { createTranscriptDecoder, type TranscriptDecoder } from '../../modules/wework-transcript'

export const TRANSCRIPT_PAGE_SIZE = 5
export {
  TRANSCRIPT_TIMEOUT_MS,
  TRANSCRIPT_ACK_TIMEOUT_MS,
} from '../../../packages/chat-core/src/runtime-transcript-transport'

// Both native decoders reject non-alphabet characters. Only the final quartet
// needs a separate canonical padding check.
function compressedLength(input: string): number {
  if (!input.length || input.length % 4) throw new Error('Invalid base64 transcript')
  if (!input.endsWith('=')) return (input.length / 4) * 3
  return (input.length / 4 - 1) * 3 + base64.decode(input.slice(-4)).length
}

class MobileTranscriptDecoder implements RuntimeTranscriptDecoder {
  private readonly native: TranscriptDecoder = createTranscriptDecoder()
  private readonly json = new PackedTranscriptJson()

  constructor(private readonly assertCurrent?: () => void) {}

  async push(payload: string, final: boolean): Promise<number> {
    this.assertCurrent?.()
    const count = compressedLength(payload)
    let input: string | null = payload
    for (;;) {
      const { text, more, plain } = await this.readBlock(input, final)
      this.json.push(text, plain)
      if (!more) return count
      input = null
    }
  }

  private async readBlock(input: string | null, final: boolean) {
    try {
      return await this.native.read(input, final)
    } finally {
      // Account changes and closed views invalidate both output and late native errors.
      this.assertCurrent?.()
    }
  }

  finish(): unknown {
    return this.json.finish()
  }

  release(): void {
    this.native.release()
  }
}

export async function decodeMobileGzipJson(
  payload: string,
  assertCurrent?: () => void
): Promise<unknown> {
  const decoder = new MobileTranscriptDecoder(assertCurrent)
  try {
    await decoder.push(payload, true)
    return decoder.finish()
  } finally {
    decoder.release()
  }
}

export async function readMobileRuntimeTranscript<T>(
  params: Record<string, unknown>,
  request: (params: Record<string, unknown>) => Promise<unknown>,
  assertCurrent?: () => void
): Promise<T> {
  return readRuntimeTranscript<T>(params, request, {
    createDecoder: () => new MobileTranscriptDecoder(assertCurrent),
    readAhead: false,
  })
}
