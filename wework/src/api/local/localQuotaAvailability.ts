import type { RuntimeUsageAvailability } from '@/providers'

type Source = 'codex' | 'antigravity'
type Capabilities = Partial<Record<Source, RuntimeUsageAvailability | null>>

const listeners = new Set<() => void>()
const revisions = { codex: 0, antigravity: 0 }
let snapshot: Capabilities = {}

// Only local discovery can authorize an automatic read. Ignore replies from
// superseded requests, retaining the same snapshot across unchanged catalogs.
export function observeLocalQuotaCapability(source: Source, signal?: AbortSignal) {
  const revision = ++revisions[source]
  return (next: RuntimeUsageAvailability | null) => {
    if (signal?.aborted || revision !== revisions[source]) return
    const previous = snapshot[source]
    if (
      previous === next ||
      (previous && next && previous.available === next.available && previous.scope === next.scope)
    )
      return
    snapshot = { ...snapshot, [source]: next }
    for (const listener of listeners) listener()
  }
}

export const localQuotaAvailability = {
  getSnapshot: () => snapshot,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}
