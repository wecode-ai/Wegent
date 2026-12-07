export const BROWSER_OPERATION_DEADLINE = Symbol('browserOperationDeadline')

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  message: string,
  signal?: AbortSignal
): Promise<T> {
  if (timeoutMs === undefined && !signal) return promise
  let timer: NodeJS.Timeout | undefined
  let abort: (() => void) | undefined
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      if (timeoutMs !== undefined) timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      if (signal) {
        abort = () => reject(new Error('Browser operation cancelled'))
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      }
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
    if (abort) signal?.removeEventListener('abort', abort)
  })
}
