import { isAbsolute } from 'node:path'
import { contentTracing } from 'electron'

export async function startE2EFilesystemTrace(): Promise<(() => Promise<string>) | undefined> {
  const path = process.env.WEWORK_E2E_FILESYSTEM_TRACE
  if (
    process.env.VITE_WEWORK_E2E !== 'true' ||
    !process.env.WEWORK_E2E_CONTROL_URL ||
    !path ||
    !isAbsolute(path)
  ) {
    return
  }
  // Startup retention and temporary-image cleanup both run in the main process.
  await contentTracing.startRecording({
    included_categories: ['node.fs.async'],
    included_process_ids: [process.pid],
  })
  return () => contentTracing.stopRecording(path)
}
