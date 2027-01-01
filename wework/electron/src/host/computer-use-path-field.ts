import { execFile } from 'node:child_process'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DesktopWindow } from './computer-use-delivery.js'

// The driver's single-line set_value and Return both try to acquire keyboard focus.
// This helper has only two operations and independently checks the live AX ancestry.
export async function changePathField(
  target: DesktopWindow,
  digest: string,
  edit: string | undefined,
  signal: AbortSignal
) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const resources = basename(root) === 'app.asar' ? join(root, '..') : join(root, 'resources')
  const helper = join(resources, 'bin', 'wework-open-panel')
  const input = JSON.stringify({ pid: target.pid, window_id: target.window_id, digest, edit })
  await new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const child = execFile(
      helper,
      [],
      { signal, timeout: 3000, maxBuffer: 1024 },
      (err, _, stderr) => {
        if (err)
          reject(
            new Error('File picker: ' + (stderr.trim() || err.code || 'operation interrupted'))
          )
        else resolve()
      }
    )
    child.stdin!.on('error', reject).end(input)
  })
}
