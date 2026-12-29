import { IntegrationError, recoverable } from './contract'
import type { Input, Request } from './isolate'

/** Load the interpreter on demand, and release its entire heap on completion. */
export async function execute(
  program: string,
  input: Input,
  request: Request,
  signal: AbortSignal
): Promise<unknown> {
  signal.throwIfAborted()
  const worker = new Worker(new URL('./isolate.worker.ts', import.meta.url), { type: 'module' })
  const cancel = new AbortController()
  try {
    return await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
        signal: cancel.signal,
      })
      worker.onerror = () => reject(new IntegrationError('program'))
      worker.onmessageerror = () => reject(new IntegrationError('program'))
      worker.onmessage = ({ data }) => {
        if (data.error) return reject(new IntegrationError(data.error, data.source))
        if (Object.hasOwn(data, 'result')) return resolve(data.result)
        void request(data.method, data.params)
          .then(value => {
            if (!signal.aborted) worker.postMessage({ id: data.id, value })
          })
          .catch(error => {
            if (!signal.aborted && recoverable(error)) {
              worker.postMessage({ id: data.id, error: error.code, source: error.source })
            } else reject(error)
          })
      }
      worker.postMessage({ program, input })
    })
  } finally {
    cancel.abort()
    worker.terminate()
  }
}
