import { mobileAbortError, throwIfAborted } from './mobileAbort'

export const pendingReadConcurrency = 4
const readers = new WeakMap<object, { active: number; waiting: Set<() => void> }>()

/** All devices or stores using one client share a single discovery budget. */
export async function readLimited<T>(
  scope: object,
  run: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  throwIfAborted(signal)
  let pool = readers.get(scope)
  if (!pool) {
    pool = { active: 0, waiting: new Set() }
    readers.set(scope, pool)
  }
  const { waiting } = pool
  if (pool.active < pendingReadConcurrency) pool.active++
  else {
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        waiting.delete(start)
        reject(mobileAbortError())
      }
      const start = () => {
        waiting.delete(start)
        signal?.removeEventListener('abort', cancel)
        resolve()
      }
      waiting.add(start)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }
  try {
    throwIfAborted(signal)
    return await run()
  } finally {
    const next = waiting.values().next().value
    if (next) next()
    else pool.active--
  }
}
