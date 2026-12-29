import { mobileAbortError, throwIfAborted } from './mobileAbort'

// Share two automatic reads between images and visualizations across mounted messages.
export function createMarkdownReadQueue() {
  const waiting = new Set<() => void>()
  let active = 0
  return async <T>(signal: AbortSignal, load: () => Promise<T>): Promise<T> => {
    throwIfAborted(signal)
    if (active >= 2) {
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
      return await load()
    } finally {
      const next = waiting.values().next().value
      if (next) next()
      else active--
    }
  }
}
