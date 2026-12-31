import { previewEncoding } from '../../wework/electron/src/shared/preview-encoding'

export async function readSourcePreview(file: Blob | Response): Promise<{ text: string }> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  } catch {
    return { text: new TextDecoder(previewEncoding(bytes, false)).decode(bytes) }
  }
}
