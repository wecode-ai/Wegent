import { OrderedItemList } from '@wegent/collaboration/platform'
import { BTreeEx } from 'sorted-btree/extended/index.js'
import type { ArchivedConversationItem } from '@/types/api'
import type {
  ArchivedSortFilter,
  ArchivedSourceFilter,
} from './ArchivedConversationsSettingsContent'

export function itemProjectKey(item: ArchivedConversationItem) {
  // A display name can change or be shared by unrelated deletion targets.
  if (item.projectId) return `${item.source}:project:${item.projectId}`
  const root = item.source === 'local' ? item.projectKey || item.workspacePath : item.workspacePath
  return `${item.source}\0${item.deviceId}\0${root}`
}

function projectDisplayName(item: ArchivedConversationItem, fallback: string) {
  const explicitName = item.projectName?.trim()
  if (explicitName) return explicitName
  const normalizedPath = item.workspacePath.replace(/[\\/]+$/, '')
  return normalizedPath.split(/[\\/]/).filter(Boolean).at(-1) || fallback
}

function matchesSearch(item: ArchivedConversationItem, query: string) {
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return true
  return [
    item.title,
    item.projectName,
    item.workspacePath,
    item.taskId,
    item.deviceAddress,
    item.deviceId,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes(normalizedQuery)
}

function archivedTimestamp(value?: string | number | null) {
  if (!value) return 0
  const timestamp = new Date(value).getTime()
  return Number.isNaN(timestamp) ? 0 : timestamp
}

// Receipts append between authoritative reads. A render can observe several at once.
function incremental<T>(
  initial: T,
  append: (previous: T, batch: Iterable<ArchivedConversationItem>, offset: number) => T
) {
  let base: ArchivedConversationItem[] | undefined
  let length = 0
  let result = initial
  return (
    items: ArchivedConversationItem[],
    receipts?: BTreeEx<number, ArchivedConversationItem>
  ) => {
    if (base !== items || (receipts?.size ?? 0) < length) {
      result = append(initial, items, 0)
      length = 0
      base = items
    }
    if (receipts && length < receipts.size) {
      result = append(result, receipts.values(length), items.length + length)
      length = receipts.size
    }
    return result
  }
}

function projectInfo(key: string, item: ArchivedConversationItem, fallback: string) {
  return {
    key,
    name: projectDisplayName(item, fallback),
    testId: item.projectId
      ? `project:${item.projectId}`
      : item.projectName || item.projectKey || item.workspacePath,
  }
}

export type ProjectOption = ReturnType<typeof projectInfo> & { order: number }
export type ArchivedProjectGroup = ReturnType<typeof projectInfo> & {
  first: ArchiveOrder
  items: OrderedItemList<ArchiveOrder>
}
type ArchiveOrder = { item: ArchivedConversationItem; order: number; timestamp: number }

export function archiveProjects(fallback: string) {
  const empty = {
    byKey: new BTreeEx<string, ProjectOption>(),
    projectGroups: new BTreeEx<ProjectOption, ProjectOption>(
      undefined,
      (a, b) => a.name.localeCompare(b.name) || a.order - b.order
    ),
    cloudProjects: new BTreeEx<string, boolean>(),
  }
  return incremental(empty, (previous, batch, offset) => {
    const byKey = previous.byKey.clone()
    const projectGroups = previous.projectGroups.clone()
    const cloudProjects = previous.cloudProjects.clone()
    for (const item of batch) {
      const key = itemProjectKey(item)
      if (item.source === 'cloud') cloudProjects.set(key, true)
      if (byKey.has(key)) continue
      const project = { ...projectInfo(key, item, fallback), order: offset++ }
      byKey.set(key, project)
      projectGroups.set(project, project)
    }
    return {
      byKey,
      projectGroups:
        projectGroups.size === previous.projectGroups.size ? previous.projectGroups : projectGroups,
      cloudProjects,
    }
  })
}

// Keep the weighted index in sync with the 72px rows, 32px header, 8px margin,
// 28px group spacing and two 1px borders in ArchivedConversationGroups.
const ARCHIVE_ROW_HEIGHT = 72
const HEADER_HEIGHT = 40
const GROUP_GAP = 28

export function archiveGroups(
  source: ArchivedSourceFilter,
  search: string,
  projectKey: string,
  sort: ArchivedSortFilter,
  fallback: string
) {
  const compareRows = (a: ArchiveOrder, b: ArchiveOrder) =>
    (sort === 'alphabetical'
      ? a.item.title.localeCompare(b.item.title)
      : b.timestamp - a.timestamp) || a.order - b.order
  const empty = {
    byKey: new BTreeEx<string, ArchivedProjectGroup>(),
    groups: new OrderedItemList<ArchivedProjectGroup>(
      (a, b) => compareRows(a.first, b.first),
      group =>
        group.items.size * ARCHIVE_ROW_HEIGHT +
        2 +
        (projectKey === 'all' ? HEADER_HEIGHT + GROUP_GAP : 0)
    ),
  }
  return incremental(empty, (previous, batch, offset) => {
    const byKey = previous.byKey.clone()
    const groups = previous.groups.snapshot()
    const incoming = new Map<string, ArchiveOrder[]>()
    for (const item of batch) {
      if (source !== 'all' && item.source !== source) continue
      const key = itemProjectKey(item)
      if (projectKey !== 'all' && key !== projectKey) continue
      if (!matchesSearch(item, search)) continue
      const timestamp =
        sort === 'alphabetical'
          ? 0
          : archivedTimestamp(
              sort === 'created' ? item.createdAt : item.updatedAt || item.createdAt
            )
      const row = { item, order: offset++, timestamp }
      const bucket = incoming.get(key)
      if (bucket) bucket.push(row)
      else incoming.set(key, [row])
    }
    for (const [key, rows] of incoming) {
      const prior = byKey.get(key)
      if (prior) groups.remove(prior)
      const items = prior?.items.snapshot() ?? new OrderedItemList(compareRows)
      for (const row of rows) items.insert(row)
      const group = {
        ...(prior ?? projectInfo(key, rows[0].item, fallback)),
        first: items.getAt(0)!,
        items,
      }
      byKey.set(key, group)
      groups.insert(group)
    }
    return { byKey, groups }
  })
}

// Only materialize rows in or just outside the viewport. The spacers preserve
// the scroll range even for a single project containing the entire archive.
export function archiveWindow(
  groups: OrderedItemList<ArchivedProjectGroup>,
  showHeaders: boolean,
  top: number,
  height: number
) {
  const overscan = 8 * ARCHIVE_ROW_HEIGHT
  const start = Math.max(0, top - overscan)
  const end = Math.max(start, top + height + overscan)
  const first = groups.indexAtWeight(start)
  const last = groups.indexAtWeight(end) + 1
  const paddingTop = groups.weightBefore(first)
  let offset = paddingTop
  const sections = groups.slice(first, last).map(group => {
    const rowsTop = offset + (showHeaders ? HEADER_HEIGHT : 0) + 1
    const from = Math.max(
      0,
      Math.min(group.items.size - 1, Math.floor((start - rowsTop) / ARCHIVE_ROW_HEIGHT))
    )
    const to = Math.min(
      group.items.size,
      Math.max(from + 1, Math.ceil((end - rowsTop) / ARCHIVE_ROW_HEIGHT))
    )
    offset = rowsTop + group.items.size * ARCHIVE_ROW_HEIGHT + 1 + (showHeaders ? GROUP_GAP : 0)
    return {
      group,
      rows: group.items.slice(from, to),
      paddingTop: from * ARCHIVE_ROW_HEIGHT,
      paddingBottom: (group.items.size - to) * ARCHIVE_ROW_HEIGHT,
    }
  })
  return { sections, paddingTop, paddingBottom: groups.totalWeight - offset }
}
