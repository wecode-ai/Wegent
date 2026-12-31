export const OPERATION_TIMEOUT_CODE = 'OPERATION_TIMEOUT'

export class OperationTimeoutError extends Error {
  readonly code = OPERATION_TIMEOUT_CODE

  constructor(message: string) {
    super(message)
    this.name = 'OperationTimeoutError'
  }
}

export function isOperationTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    error.name === 'OperationTimeoutError' ||
    (error as { code?: unknown }).code === OPERATION_TIMEOUT_CODE
  )
}

export function waitForSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  const abortReason = () =>
    signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled')
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(abortReason())
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortReason())
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      }
    )
  })
}

export async function runWithTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new OperationTimeoutError(message)), timeoutMs)
  try {
    const task = Promise.resolve(operation(controller.signal))
    return await waitForSignal(task, controller.signal)
  } finally {
    clearTimeout(timer)
  }
}
