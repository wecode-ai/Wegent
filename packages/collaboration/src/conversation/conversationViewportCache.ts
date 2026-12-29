import type { VirtualItem } from '@tanstack/react-virtual'

const MAX_CONVERSATION_CACHE_ENTRIES = 50
const scrollSnapshotsByConversation = new Map<string, ConversationScrollSnapshot>()
interface MeasurementSnapshot {
  items: VirtualItem[]
  layout?: VirtualMeasurementLayout
  validated?: { layout: VirtualMeasurementLayout; items: VirtualItem[] }
}
const virtualMeasurementsByConversation = new Map<string, MeasurementSnapshot>()

type Signatures = Pick<ReadonlyMap<string, string>, 'get'>

export interface VirtualMeasurementLayout {
  key: string
  messages: Signatures
  append?: { base: Signatures; rows: ReadonlyArray<{ id: string }> }
  tail?: ReadonlyMap<string, string>
}

export function measurementSignature(layout: VirtualMeasurementLayout, id: string) {
  return layout.tail?.get(id) ?? layout.messages.get(id)
}

// Recheck only rows that changed in the live tail or joined the immutable
// prefix. A replaced snapshot always requires a full validation.
function sameMeasurements(
  saved: VirtualMeasurementLayout,
  before: VirtualMeasurementLayout,
  after: VirtualMeasurementLayout
) {
  function unchanged(id: string) {
    const original = measurementSignature(saved, id)
    return (
      original === undefined ||
      (measurementSignature(before, id) === original) ===
        (measurementSignature(after, id) === original)
    )
  }
  if (before.messages !== after.messages) {
    if (after.append?.base !== before.messages) return false
    for (const { id } of after.append.rows) if (!unchanged(id)) return false
  }
  if (before.tail === after.tail) return true
  if (before.tail) for (const id of before.tail.keys()) if (!unchanged(id)) return false
  if (after.tail)
    for (const id of after.tail.keys()) if (!before.tail?.has(id) && !unchanged(id)) return false
  return true
}

export interface ConversationViewportAnchor {
  messageId: string
  itemId: string | null
  chunkIndex: string | null
  anchorIndex: number
  text: string
  textOffset: number | null
  offsetFromScrollerTop: number
}

export interface ConversationScrollSnapshot {
  distanceFromBottomPx: number
  pinnedToBottom: boolean
  anchor?: ConversationViewportAnchor
}

export function getConversationScrollSnapshot(key: string): ConversationScrollSnapshot | undefined {
  return touchEntry(scrollSnapshotsByConversation, key)
}

export function hasConversationScrollSnapshot(key: string): boolean {
  return scrollSnapshotsByConversation.has(key)
}

export function cacheConversationScrollSnapshot(key: string, snapshot: ConversationScrollSnapshot) {
  cacheBoundedEntry(scrollSnapshotsByConversation, key, snapshot)
}

export function getConversationVirtualMeasurements(
  key: string,
  layout?: VirtualMeasurementLayout
): VirtualItem[] | undefined {
  const snapshot = touchEntry(virtualMeasurementsByConversation, key)
  if (!snapshot || !layout) return snapshot?.items
  const saved = snapshot.layout
  if (!saved || saved.key !== layout.key) return undefined
  const cached = snapshot.validated
  if (cached && sameMeasurements(saved, cached.layout, layout)) {
    cached.layout = layout
    return cached.items
  }
  // Never restore expansion/edit/search geometry as the default collapsed row.
  const items = snapshot.items.filter(item => {
    if (typeof item.key !== 'string') return false
    const signature = measurementSignature(layout, item.key)
    return signature !== undefined && signature === measurementSignature(saved, item.key)
  })
  snapshot.validated = { layout, items }
  return items
}

export function cacheConversationVirtualMeasurements(
  key: string,
  measurements: VirtualItem[],
  layout?: VirtualMeasurementLayout
) {
  if (!measurements.length) virtualMeasurementsByConversation.delete(key)
  else cacheBoundedEntry(virtualMeasurementsByConversation, key, { items: measurements, layout })
}

export function evictConversationViewport(key: string) {
  scrollSnapshotsByConversation.delete(key)
  virtualMeasurementsByConversation.delete(key)
}

export function migrateConversationViewport(previousKey: string, nextKey: string) {
  const scroll = getConversationScrollSnapshot(previousKey)
  if (scroll && !getConversationScrollSnapshot(nextKey)) {
    cacheConversationScrollSnapshot(nextKey, scroll)
  }
  const measurements = getConversationVirtualMeasurements(previousKey)
  if (measurements && !getConversationVirtualMeasurements(nextKey)) {
    cacheConversationVirtualMeasurements(
      nextKey,
      measurements,
      virtualMeasurementsByConversation.get(previousKey)?.layout
    )
  }
  evictConversationViewport(previousKey)
}

export function clearConversationViewportCache() {
  scrollSnapshotsByConversation.clear()
  virtualMeasurementsByConversation.clear()
}

export function getConversationViewportCacheStats() {
  return {
    scrollSnapshotEntries: scrollSnapshotsByConversation.size,
    virtualMeasurementEntries: virtualMeasurementsByConversation.size,
  }
}

function touchEntry<T>(entries: Map<string, T>, key: string): T | undefined {
  const value = entries.get(key)
  if (value === undefined) return undefined
  entries.delete(key)
  entries.set(key, value)
  return value
}

function cacheBoundedEntry<T>(entries: Map<string, T>, key: string, value: T) {
  entries.delete(key)
  entries.set(key, value)
  while (entries.size > MAX_CONVERSATION_CACHE_ENTRIES) {
    const oldestKey = entries.keys().next().value
    if (oldestKey === undefined) return
    entries.delete(oldestKey)
  }
}
