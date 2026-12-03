import { createRequestCache } from '@wegent/chat-core/request-cache'
import { ExpiredPluginInventoryRequest } from './codexInstalledCatalog'

export interface PluginDetailReadOptions {
  version?: string
  refresh?: boolean
}

/** Reuse presentation data within one verified account/device/mutation scope. */
export function createPluginDetailCache<T>(isComplete: (value: T) => boolean = () => true) {
  let identity: string | undefined
  let epoch = 0
  const cache = createRequestCache(() => epoch)
  const revisions = new Map<string, number>()
  const completed = new Map<string, T>()
  const pending = new Map<string, { force: boolean; promise: Promise<T> }>()
  const invalidate = () => {
    epoch += 1
    cache.invalidate()
    revisions.clear()
    completed.clear()
    pending.clear()
  }
  const read = (scope: string, key: string, load: (previous?: T) => Promise<T>, force = false) => {
    if (identity !== scope) {
      invalidate()
      identity = scope
    }
    const previous = pending.get(key)
    if (previous && (!force || previous.force)) return previous.promise
    if (force) {
      cache.invalidate(key)
      revisions.set(key, (revisions.get(key) ?? 0) + 1)
    }
    const admittedEpoch = epoch
    const revision = revisions.get(key)
    const promise = cache.get(
      key,
      async () => {
        const result = await load(completed.get(key))
        if (epoch !== admittedEpoch || revisions.get(key) !== revision)
          throw new ExpiredPluginInventoryRequest()
        if (isComplete(result)) completed.set(key, result)
        else {
          // The pending request may return partial data without retaining a successful cache entry.
          cache.invalidate(key)
        }
        return result
      },
      60_000
    )
    const entry = { force, promise }
    pending.set(key, entry)
    const settled = () => {
      if (pending.get(key) === entry) pending.delete(key)
    }
    void promise.then(settled, settled)
    return promise
  }
  return { read, invalidate }
}
