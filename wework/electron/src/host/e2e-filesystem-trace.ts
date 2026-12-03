import { dirname, isAbsolute, join } from 'node:path'
import { contentTracing } from 'electron'
import { cleanupStaleTemporaryImages } from './image-context-actions.js'

export async function startE2EFilesystemTrace() {
  const path = process.env.WEWORK_E2E_FILESYSTEM_TRACE
  if (
    process.env.VITE_WEWORK_E2E !== 'true' ||
    !process.env.WEWORK_E2E_CONTROL_URL ||
    !path ||
    !isAbsolute(path)
  ) {
    return cleanupStaleTemporaryImages
  }
  // Startup retention and temporary-image cleanup both run in the main process.
  await contentTracing.startRecording({
    included_categories: ['node.fs.async'],
    included_process_ids: [process.pid],
  })
  const imageRoot = join(dirname(path), 'image-cleanup-fixtures')
  let recording = true
  return async () => {
    const stopAfterCleanup = recording
    recording = false
    try {
      await cleanupStaleTemporaryImages(imageRoot)
    } finally {
      if (stopAfterCleanup) await contentTracing.stopRecording(path)
    }
  }
}
