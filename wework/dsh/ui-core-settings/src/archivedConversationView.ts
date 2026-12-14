import { BTreeEx } from 'sorted-btree/extended/index.js'
import type { ArchivedConversationItem } from '@/types/api'
import type {
  ArchivedProjectGroup,
  ArchivedSortFilter,
  ArchivedSourceFilter,
} from './ArchivedConversationsSettingsContent'

export function itemProjectKey(item: ArchivedConversationItem) {
  if (item.projectId) return `project:${item.projectId}`
  return item.projectName || item.projectKey || item.workspacePath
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

export type ProjectOption = { key: string; name: string; order: number }
export type ArchiveOrder = { item: ArchivedConversationItem; order: number }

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
      const project = { key, name: projectDisplayName(item, fallback), order: offset++ }
      byKey.set(key, project)
      projectGroups.set(project, project)
    }
    return { byKey, projectGroups, cloudProjects }
  })
}

export function archiveGroups(
  source: ArchivedSourceFilter,
  search: string,
  projectKey: string,
  sort: ArchivedSortFilter,
  fallback: string
) {
  const compare = (left: ArchivedConversationItem, right: ArchivedConversationItem) => {
    if (sort === 'alphabetical') return left.title.localeCompare(right.title)
    if (sort === 'created')
      return archivedTimestamp(right.createdAt) - archivedTimestamp(left.createdAt)
    return (
      archivedTimestamp(right.updatedAt || right.createdAt) -
      archivedTimestamp(left.updatedAt || left.createdAt)
    )
  }

  const compareRows = (a: ArchiveOrder, b: ArchiveOrder) =>
    compare(a.item, b.item) || a.order - b.order
  const empty = {
    byKey: new BTreeEx<string, ArchivedProjectGroup>(),
    groups: new BTreeEx<ArchiveOrder, ArchivedProjectGroup>(undefined, compareRows),
  }
  return incremental(empty, (previous, batch, offset) => {
    const byKey = previous.byKey.clone()
    const groups = previous.groups.clone()
    const incoming = new Map<string, ArchiveOrder[]>()
    for (const item of batch) {
      if (source !== 'all' && item.source !== source) continue
      const key = itemProjectKey(item)
      if (projectKey !== 'all' && key !== projectKey) continue
      if (!matchesSearch(item, search)) continue
      const row = { item, order: offset++ }
      const bucket = incoming.get(key)
      if (bucket) bucket.push(row)
      else incoming.set(key, [row])
    }
    for (const [key, rows] of incoming) {
      const prior = byKey.get(key)
      const name = prior?.name ?? projectDisplayName(rows[0].item, fallback)
      let items
      if (prior) {
        groups.delete(prior.first)
        items = prior.items.clone()
        for (const row of rows) items.set(row, row.item)
      } else {
        rows.sort(compareRows)
        items = BTreeEx.bulkLoad(
          rows,
          rows.map(row => row.item),
          32,
          compareRows
        )
      }
      const first = items.minKey()!
      const group = { key, name, first, items }
      byKey.set(key, group)
      groups.set(first, group)
    }
    return { byKey, groups }
  })
}
