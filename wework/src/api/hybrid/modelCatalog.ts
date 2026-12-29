import type { UnifiedModel } from '@/types/api'
import { ApiError } from '../http'

type LoadResult = { error: unknown } | null

/** Publish one model source independently, refreshing only on explicit requests. */
export function createModelCatalog(
  source: 'local' | 'cloud',
  load: (signal: AbortSignal, forceRefresh: boolean) => Promise<UnifiedModel[]>
) {
  let models: UnifiedModel[] = []
  let loadStarted = false
  let lastResult: LoadResult | undefined
  let request: AbortController | null = null
  let requestPromise: Promise<LoadResult> | null = null
  const listeners = new Set<() => void>()

  function loadCatalog(forceRefresh: boolean) {
    if (requestPromise) return requestPromise
    loadStarted = true
    const controller = new AbortController()
    request = controller
    requestPromise = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted()
        return load(controller.signal, forceRefresh)
      })
      .then(nextModels => {
        controller.signal.throwIfAborted()
        models = nextModels
        lastResult = null
        listeners.forEach(listener => listener())
        return null
      })
      .catch(error => {
        const failed = { error }
        if (request !== controller) return failed
        lastResult = failed
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          models = []
        }
        console.warn(`[Wework] Failed to refresh ${source} models`, error)
        listeners.forEach(listener => listener())
        return failed
      })
      .finally(() => {
        if (request !== controller) return
        request = null
        requestPromise = null
      })
    return requestPromise
  }

  return {
    refresh(options?: { invalidate?: boolean }) {
      if (options?.invalidate) {
        const previous = request
        request = null
        requestPromise = null
        previous?.abort()
      }
      return loadCatalog(true)
    },
    loadIfNeeded() {
      if (!loadStarted) loadCatalog(false)
      return lastResult !== undefined ? Promise.resolve() : requestPromise
    },
    // Explicit selections may retry a previous failure, sharing any in-flight refresh.
    readForSelection() {
      return this.read(Boolean(lastResult))
    },
    async read(forceRefresh = false) {
      const result = await (forceRefresh || !loadStarted
        ? loadCatalog(forceRefresh)
        : (requestPromise ?? lastResult))
      if (result) throw result.error
      return models
    },
    getModels(): UnifiedModel[] {
      return models
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return
        queueMicrotask(() => {
          if (listeners.size || !request) return
          const controller = request
          request = null
          requestPromise = null
          loadStarted = false
          controller.abort()
        })
      }
    },
  }
}
