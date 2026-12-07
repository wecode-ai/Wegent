import { stat } from 'node:fs/promises'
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
      if (stopAfterCleanup) {
        const output = await contentTracing.stopRecording(path)
        const artifact = await stat(path).then(
          file => ({ bytes: file.size }),
          (error: NodeJS.ErrnoException) => ({ errorCode: error.code })
        )
        console.info('[e2e-filesystem-trace] recording stopped', {
          returnedPath: output ? (output === path ? 'requested' : 'different') : 'empty',
          ...artifact,
        })
      }
    }
  }
}
