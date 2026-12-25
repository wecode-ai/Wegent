import BrowserImportWorker from './browserImport.worker?worker'
import type { ImportRequest, ImportResults } from './browserImportParser'
export type { ImportKind } from './browserImportParser'

export async function collectImports(request: ImportRequest) {
  const worker = new BrowserImportWorker()
  try {
    return await new Promise<ImportResults>((resolve, reject) => {
      worker.onerror = worker.onmessageerror = () =>
        reject(new Error('Could not process browser export.'))
      worker.onmessage = ({ data }: MessageEvent<ImportResults>) => resolve(data)
      worker.postMessage(request)
    })
  } finally {
    worker.terminate()
  }
}
