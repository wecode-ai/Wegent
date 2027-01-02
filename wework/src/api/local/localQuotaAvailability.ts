import type { RuntimeProviderId, RuntimeUsageAvailability } from '@/providers'

type Source = RuntimeProviderId | 'antigravity'
type Capabilities = Partial<Record<Source, RuntimeUsageAvailability | null>> & {
  discoverMissing?: boolean
}

const listeners = new Set<() => void>()
let nextRevision = 0
const published: Partial<Record<Source, number>> = {}
let snapshot: Capabilities = {}

function publish(next: Capabilities) {
  snapshot = next
  for (const listener of listeners) listener()
}

// A window can be ready without ever mounting a model picker. Let its
// subscribers check unknown providers once without loading a full catalog.
export function discoverMissingLocalQuotas() {
  if (!snapshot.discoverMissing) publish({ ...snapshot, discoverMissing: true })
}

export function shouldReadLocalQuota(
  availability: RuntimeUsageAvailability | null | undefined,
  discoverMissing?: boolean
) {
  return availability === undefined ? discoverMissing === true : availability?.available === true
}

// Only a published result supersedes earlier reads. An aborted picker must
// not invalidate discovery owned by the status bar.
export function observeLocalQuotaCapability(source: Source, signal?: AbortSignal) {
  const revision = ++nextRevision
  return (next: RuntimeUsageAvailability | null) => {
    if (signal?.aborted || revision < (published[source] ?? 0)) return
    published[source] = revision
    const previous = snapshot[source]
    if (
      previous === next ||
      (previous && next && previous.available === next.available && previous.scope === next.scope)
    )
      return
    publish({ ...snapshot, [source]: next })
  }
}

export const localQuotaAvailability = {
  getSnapshot: () => snapshot,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}
