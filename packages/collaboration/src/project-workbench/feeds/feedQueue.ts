// Each enabled installation submits at most one run. Admit two runs at once
// and remove cancelled waiters without scanning other projects.
export function createFeedQueue() {
  const waiting = new Set<() => void>()
  let running = 0

  function reserve(signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const cancel = () => {
        waiting.delete(admit)
        reject(signal.reason)
      }
      const admit = () => {
        waiting.delete(admit)
        signal.removeEventListener('abort', cancel)
        running++
        resolve()
      }
      if (signal.aborted) cancel()
      else if (running < 2) admit()
      else {
        signal.addEventListener('abort', cancel, { once: true })
        waiting.add(admit)
      }
    })
  }

  return async function run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    await reserve(signal)
    try {
      signal.throwIfAborted()
      return await operation()
    } finally {
      running--
      waiting.values().next().value?.()
    }
  }
}
