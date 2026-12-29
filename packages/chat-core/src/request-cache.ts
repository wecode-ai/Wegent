interface Entry {
  value?: unknown
  loadedAt?: number
  pending?: Promise<unknown>
}

const clients = new WeakMap<object, ReturnType<typeof createRequestCache>>()

/** Share identical reads and invalidation across API adapters using one transport. */
export function getClientRequestCache(client: { getCacheScope?(): unknown }) {
  let cache = clients.get(client)
  if (!cache) {
    cache = createRequestCache(() => client.getCacheScope?.())
    clients.set(client, cache)
  }
  return cache
}

const REQUEST_TIMEOUT_MS = 10_000

/** Bound the lifetime of the shared transport even when it ignores cancellation. */
export async function withRequestDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new DOMException('Cloud request timed out', 'TimeoutError')
      reject(error)
      controller.abort(error)
    }, REQUEST_TIMEOUT_MS)
  })
  try {
    return await Promise.race([run(controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}

// One subscriber can leave without cancelling a shared read for the others.
export function subscribeToRequest<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', abort, { once: true })
    void request.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Successful reads belong to one client session; failures are never cached. */
export function createRequestCache(scope: () => unknown = () => undefined) {
  const entries = new Map<string, Entry>()
  let currentScope = scope()

  function synchronize() {
    const nextScope = scope()
    if (nextScope !== currentScope) {
      entries.clear()
      currentScope = nextScope
    }
  }

  return {
    // Zero refreshes the cached value. In-flight reads only share an outstanding request.
    get<T>(
      key: string,
      load: () => Promise<T>,
      maxAgeMs: number | 'in-flight' = 60_000,
      signal?: AbortSignal
    ): Promise<T> {
      if (signal?.aborted)
        return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      synchronize()
      const previous = entries.get(key)
      if (previous?.pending) return subscribeToRequest(previous.pending as Promise<T>, signal)
      if (
        maxAgeMs !== 'in-flight' &&
        previous?.loadedAt !== undefined &&
        Date.now() - previous.loadedAt < maxAgeMs
      ) {
        return Promise.resolve(previous.value as T)
      }
      const entry: Entry = { value: previous?.value }
      entries.set(key, entry)
      const pending = Promise.resolve()
        .then(load)
        .then(
          value => {
            synchronize()
            if (entries.get(key) !== entry) return value
            if (maxAgeMs === 'in-flight') {
              entries.delete(key)
            } else {
              entry.value = value
              entry.loadedAt = Date.now()
              entry.pending = undefined
            }
            return value
          },
          error => {
            if (entries.get(key) === entry) entries.delete(key)
            throw error
          }
        )
      entry.pending = pending
      return subscribeToRequest(pending, signal)
    },
    invalidateKey(key: string) {
      synchronize()
      entries.delete(key)
    },
    invalidate(prefix = '') {
      synchronize()
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) entries.delete(key)
      }
    },
  }
}
