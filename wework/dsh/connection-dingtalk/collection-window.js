export const GROUP_CATCH_UP_WINDOW_MINUTES = 15
export const EXACT_SOURCE_OVERLAP_MS = 5 * 60_000
export const BROAD_SOURCE_OVERLAP_MS = 60_000
export const PAGINATED_OVERLAP_MS = 30_000
export const SEEN_CLOCK_SKEW_MS = 60_000
export const MAX_SEEN_IDS = 300
export const MAX_SEEN_BYTES = 24 * 1024

function parseTimestamp(value) {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function readSeenIds(raw) {
  const seen = new Map()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return seen
  for (const [id, at] of Object.entries(raw)) {
    if (typeof id === 'string' && id && typeof at === 'number' && Number.isFinite(at)) {
      seen.set(id, at)
    }
  }
  return seen
}

function isBroadSource(source) {
  if (source.inquiryScope === true) return false
  return source.scope === 'all' || source.collectionKey === 'all-messages'
}

function overlapDuration(source, windowMinutes, paginated = false) {
  let overlapMs = isBroadSource(source) ? BROAD_SOURCE_OVERLAP_MS : EXACT_SOURCE_OVERLAP_MS
  if (source.collectionKey === 'all-messages' && windowMinutes !== undefined) {
    overlapMs = Math.min(overlapMs, Math.floor((windowMinutes * 60_000) / 2))
  }
  if (paginated) {
    overlapMs = Math.min(
      overlapMs,
      isBroadSource(source) ? PAGINATED_OVERLAP_MS : BROAD_SOURCE_OVERLAP_MS
    )
  }
  return overlapMs
}

export function resolveCollectionWindow(source, checkpoint, now, required) {
  const watermark = checkpoint?.after ?? required(source, 'enabledAfter')
  const watermarkMs = Date.parse(watermark)
  const boundedGroup = source.collectionKey === 'all-messages'
  const windowMinutes = boundedGroup ? checkpoint?.windowMinutes : undefined
  const windowEnd = boundedGroup
    ? Math.min(now, watermarkMs + (windowMinutes ?? GROUP_CATCH_UP_WINDOW_MINUTES) * 60_000)
    : now
  const until = checkpoint?.until ?? new Date(windowEnd).toISOString()
  const untilMs = Date.parse(until)
  const enabledAfterMs = parseTimestamp(source.enabledAfter)
  const floorMs = enabledAfterMs ?? watermarkMs
  const activeOverlapMs = overlapDuration(source, windowMinutes)

  let start = watermark
  if (checkpoint?.until === undefined) {
    const persistedOverlapMs = parseTimestamp(checkpoint?.overlapAfter)
    if (persistedOverlapMs !== undefined) {
      const startMs = Math.min(watermarkMs, Math.max(floorMs, persistedOverlapMs))
      if (startMs < watermarkMs) start = new Date(startMs).toISOString()
    } else if (now - watermarkMs < activeOverlapMs) {
      const startMs = Math.max(floorMs, watermarkMs - activeOverlapMs)
      if (startMs < watermarkMs) start = new Date(startMs).toISOString()
    }
  }

  return {
    source,
    start,
    until,
    untilMs,
    cursor: checkpoint?.cursor ?? '0',
    boundedGroup,
    windowMinutes,
    floorMs,
    catchingUp: boundedGroup && untilMs < now,
    paginated: checkpoint?.until !== undefined && (checkpoint?.cursor ?? '0') !== '0',
    seen: readSeenIds(checkpoint?.seen),
    hadSeen: checkpoint?.seen !== undefined,
  }
}

function entryByteLength(id) {
  // JSON.stringify accounts for quotes and escape expansion; add :1796627039000, overhead.
  return Buffer.byteLength(JSON.stringify(id), 'utf8') + 16
}

function pruneSeen(seen, minTimestampMs) {
  const kept = []
  let totalBytes = 2
  for (const [id, at] of seen.entries()) {
    if (at >= minTimestampMs) {
      const bytes = entryByteLength(id)
      kept.push([id, at, bytes])
      totalBytes += bytes
    }
  }
  if (kept.length <= MAX_SEEN_IDS && totalBytes <= MAX_SEEN_BYTES) {
    return kept.map(([id, at]) => [id, at])
  }
  kept.sort((a, b) => a[1] - b[1])
  let dropIndex = 0
  while (
    dropIndex < kept.length &&
    (kept.length - dropIndex > MAX_SEEN_IDS || totalBytes > MAX_SEEN_BYTES)
  ) {
    totalBytes -= kept[dropIndex][2]
    dropIndex++
  }
  return kept.slice(dropIndex).map(([id, at]) => [id, at])
}

export function buildNextCheckpoint(windowState, { events, hasMore, nextCursor }, now) {
  const {
    source,
    start,
    until,
    untilMs,
    windowMinutes,
    floorMs,
    catchingUp,
    paginated,
    seen,
    hadSeen,
  } = windowState

  for (const event of events) {
    const parsedAt = parseTimestamp(event.at)
    const atMs = parsedAt === undefined ? untilMs : Math.min(parsedAt, untilMs + SEEN_CLOCK_SKEW_MS)
    const previous = seen.get(event.id)
    seen.set(event.id, previous === undefined ? atMs : Math.max(previous, atMs))
  }

  // Evaluate hotness with the same un-shrunk threshold used by resolveCollectionWindow so a
  // multi-page drain cannot drop seen/overlapAfter and trigger an un-deduplicated rescan next poll.
  const hotThresholdMs = overlapDuration(source, windowMinutes, false)
  const nextOverlapMs = overlapDuration(source, windowMinutes, hasMore || paginated)
  const isHot = now - untilMs < hotThresholdMs

  if (hasMore) {
    const nextCheckpoint = { after: start, until, cursor: nextCursor }
    if (windowMinutes !== undefined) nextCheckpoint.windowMinutes = windowMinutes
    if ((isHot || hadSeen) && seen.size > 0) {
      const entries = pruneSeen(seen, -Infinity)
      if (entries.length > 0) nextCheckpoint.seen = Object.fromEntries(entries)
    }
    return nextCheckpoint
  }

  const nextCheckpoint = { after: until, cursor: '0' }
  if (windowMinutes !== undefined && catchingUp) nextCheckpoint.windowMinutes = windowMinutes
  if (!isHot) return nextCheckpoint

  // Preserve the full overlap window even when seen is capped so late-indexed messages sharing
  // a pruned timestamp are still queried; downstream stores deduplicate persisted message IDs.
  const overlapAfterMs = Math.max(floorMs, untilMs - nextOverlapMs)
  const entries = pruneSeen(seen, overlapAfterMs - SEEN_CLOCK_SKEW_MS)
  if (overlapAfterMs < untilMs) {
    nextCheckpoint.overlapAfter = new Date(overlapAfterMs).toISOString()
  }
  if (entries.length > 0) {
    nextCheckpoint.seen = Object.fromEntries(entries)
  }
  return nextCheckpoint
}
