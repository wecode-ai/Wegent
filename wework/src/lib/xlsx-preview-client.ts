import { skippedRecalcReport, type SpreadsheetRecalcResult } from './xlsx-preview-report'

const XLSX_MIME_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel.sheet.macroenabled.12',
])

export function isXlsxPreviewFile(file: Pick<File, 'name' | 'type'>): boolean {
  return (
    /\.xls[xm]$/i.test(file.name) ||
    XLSX_MIME_TYPES.has(file.type.split(';', 1)[0].trim().toLowerCase())
  )
}

function createRecalcWorker(): Worker {
  return new Worker(new URL('./xlsx-preview.worker.ts', import.meta.url), { type: 'module' })
}

/**
 * Recalculates a workbook away from the renderer's main thread. Each request
 * owns its worker: aborting terminates it at once, even in the middle of a
 * synchronous parse. A worker that fails leaves the original file on screen,
 * reported as not checked.
 */
export function recalculateXlsxInWorker(
  file: File,
  signal: AbortSignal,
  createWorker: () => Worker = createRecalcWorker
): Promise<SpreadsheetRecalcResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const worker = createWorker()
    const stop = () => {
      worker.terminate()
      signal.removeEventListener('abort', cancel)
    }
    const cancel = () => {
      stop()
      reject(signal.reason)
    }
    const fail = () => {
      stop()
      resolve({
        file,
        report: skippedRecalcReport(),
        timings: { parseMs: 0, evaluateMs: 0, packMs: 0 },
      })
    }
    signal.addEventListener('abort', cancel, { once: true })
    worker.onmessage = ({ data }: MessageEvent<SpreadsheetRecalcResult>) => {
      stop()
      resolve(data)
    }
    worker.onerror = fail
    worker.onmessageerror = fail
    worker.postMessage(file)
  })
}
