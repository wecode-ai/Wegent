import { MAX_INLINE_VISUALIZATION_BYTES } from '@wegent/chat-core/inline-visualization'
import { readElectronLocalFile } from '@/lib/electron-local-file'

export async function readInlineVisualizationHtml(path: string): Promise<string> {
  return new TextDecoder().decode(
    await readElectronLocalFile(path, { maxBytes: MAX_INLINE_VISUALIZATION_BYTES })
  )
}
