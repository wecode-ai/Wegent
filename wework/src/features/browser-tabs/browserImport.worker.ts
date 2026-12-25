import { parseImports, type ImportRequest } from './browserImportParser'

self.onmessage = async ({ data }: MessageEvent<ImportRequest>) => {
  const result = await parseImports(data)
  self.postMessage(result)
}
