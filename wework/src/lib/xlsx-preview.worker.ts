import { recalculateXlsxForPreview } from './xlsx-preview-recalc'

self.onmessage = async ({ data }: MessageEvent<File>) => {
  self.postMessage(await recalculateXlsxForPreview(data))
}
