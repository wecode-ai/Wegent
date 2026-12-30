type BoardTransport = {
  getCacheScope?(): unknown
  get<T>(
    path: string,
    options: { cache: RequestCache; headers: Record<string, string> }
  ): Promise<T>
}

// Keep one authorized projection per transport. Each validation still goes through
// the server's current visibility and membership checks, including after mutations.
export function createBoardSnapshotReader<T extends object>(client: BoardTransport) {
  let last: { scope: unknown; path: string; revision: string; snapshot: T } | undefined
  let generation = 0
  return async (path: string): Promise<T> => {
    const scope = client.getCacheScope?.()
    const previous = last && last.path === path && last.scope === scope ? last : undefined
    const current = ++generation
    const response = await client.get<T | { revision: string; snapshot?: T }>(path, {
      cache: 'no-store',
      headers: { 'X-Board-Revision': previous?.revision ?? 'initial' },
    })
    if (scope !== client.getCacheScope?.()) throw new Error('Board account changed')
    if (!('revision' in response)) return response
    const snapshot =
      response.snapshot ??
      (previous?.revision === response.revision ? previous.snapshot : undefined)
    if (!snapshot) throw new Error('Missing board snapshot')
    if (generation === current) last = { scope, path, revision: response.revision, snapshot }
    return snapshot
  }
}

export function memoizeBoardProjection<T extends object, U>(
  project: (value: T, projectId: string) => U
) {
  const cache = new WeakMap<T, { id: string; value: U }>()
  return (snapshot: T, id: string) => {
    const previous = cache.get(snapshot)
    if (previous?.id === id) return previous.value
    const value = project(snapshot, id)
    cache.set(snapshot, { id, value })
    return value
  }
}
