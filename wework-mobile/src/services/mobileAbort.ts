/** Only local transport failures can keep an already scoped preview visible. */
export class MobileTransportError extends Error {}

/** React Native's AbortSignal supports aborted and events, not throwIfAborted or reason. */
export function mobileAbortError(): Error {
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  return error
}

export function throwIfAborted(signal?: Pick<AbortSignal, 'aborted'>): void {
  if (signal?.aborted) throw mobileAbortError()
}

export function createTransferLimiter(limit: number) {
  const waiting = new Set<() => void>()
  let active = 0
  return async <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
    throwIfAborted(signal)
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          waiting.delete(resume)
          reject(mobileAbortError())
        }
        const resume = () => {
          waiting.delete(resume)
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        signal.addEventListener('abort', cancel, { once: true })
        waiting.add(resume)
      })
    } else active++
    try {
      throwIfAborted(signal)
      return await work()
    } finally {
      const next = waiting.values().next().value
      if (next) next()
      else active--
    }
  }
}
