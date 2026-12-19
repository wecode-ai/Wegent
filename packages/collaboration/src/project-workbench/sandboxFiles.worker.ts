import type { WorkbenchFiles } from './client'
import { prepareFiles } from './sandboxFiles'

// One worker per launch keeps untrusted input and the lexer's high-water
// memory out of the renderer. Only the decoded buffers cross back.
self.onmessage = ({ data }: MessageEvent<{ bundle: WorkbenchFiles; entry: string }>) => {
  try {
    const prepared = prepareFiles(data.bundle, data.entry)
    self.postMessage(prepared, { transfer: prepared.buffers })
  } catch {
    self.postMessage(null)
  }
}
