// JSZip exposes internalStream at runtime but omits it on the entry type.
// Cap actual decoded chunks, since the ZIP's declared sizes are untrusted.
interface ZipStream {
  on(event: 'data', handler: (bytes: Uint8Array) => void): ZipStream
  on(event: 'error', handler: (error: unknown) => void): ZipStream
  on(event: 'end', handler: () => void): ZipStream
  pause(): void
  resume(): void
}

export function decompressZipEntry(
  entry: import('jszip').JSZipObject,
  limit: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    const stream = (
      entry as typeof entry & { internalStream(type: 'uint8array'): ZipStream }
    ).internalStream('uint8array')
    let stopped = false
    const abort = () => stop(signal?.reason)
    function stop(reason: unknown) {
      if (stopped) return
      stopped = true
      signal?.removeEventListener('abort', abort)
      stream.pause()
      chunks.length = 0
      reject(reason)
    }
    signal?.addEventListener('abort', abort)
    stream
      .on('data', (chunk) => {
        if (stopped) return
        size += chunk.byteLength
        if (size > limit) {
          stop(new Error('TOO_LARGE'))
          return
        }
        chunks.push(chunk)
      })
      .on('error', stop)
      .on('end', () => {
        if (stopped) return
        signal?.removeEventListener('abort', abort)
        const data = new Uint8Array(size)
        let pos = 0
        for (const chunk of chunks) {
          data.set(chunk, pos)
          pos += chunk.byteLength
        }
        resolve(data)
      })
      .resume()
  })
}
