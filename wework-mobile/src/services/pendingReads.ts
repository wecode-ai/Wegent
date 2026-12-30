import type { ConversationItem } from '@/types/runtime'
import { mobileAbortError, throwIfAborted } from './mobileAbort'

export const pendingReadConcurrency = 4

export function sourceWork() {
  return {
    partialTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    changedTasks: new Map<string, ConversationItem>(),
    // A queued manual refresh must survive later background invalidations.
    dirty: new Map<string, boolean>(),
  }
}

// Revocation invalidates both scheduled and in-flight reads, even after a rapid regrant.
export class PendingReadBatch {
  private source = new AbortController()
  readonly signal = this.source.signal
  // Project writes supersede the inbox snapshot, but not sibling device reads.
  readonly projects = new AbortController()
  private active = new Map<string, AbortController>()
  private invalid = new Set<string>()

  revoke(id: string) {
    this.invalid.add(id)
    this.active.get(id)?.abort()
  }

  abort() {
    this.source.abort()
    this.projects.abort()
    for (const controller of this.active.values()) controller.abort()
  }

  get complete() {
    return !this.invalid.size && !this.projects.signal.aborted
  }

  async read(ids: string[], run: (id: string, signal: AbortSignal) => Promise<void>) {
    let index = 0
    const worker = async () => {
      while (!this.signal.aborted && index < ids.length) {
        const id = ids[index++]!
        if (this.invalid.has(id)) continue
        const controller = new AbortController()
        this.active.set(id, controller)
        try {
          await run(id, controller.signal)
        } finally {
          this.active.delete(id)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(ids.length, pendingReadConcurrency) }, worker))
  }
}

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
