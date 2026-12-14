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

function mergeSorted<T>(
  existing: T[],
  incoming: T[],
  compare: (left: T, right: T) => number,
  sorted = false
) {
  if (!incoming.length) return existing
  if (!sorted && incoming.length > 1) incoming.sort(compare)
  if (!existing.length) return incoming
  if (compare(incoming[incoming.length - 1], existing[0]) < 0) return incoming.concat(existing)
  if (compare(existing[existing.length - 1], incoming[0]) <= 0) return existing.concat(incoming)
  const merged: T[] = []
  let index = 0
  for (const item of incoming) {
    while (index < existing.length && compare(existing[index], item) <= 0) {
      merged.push(existing[index++])
    }
    merged.push(item)
  }
  return merged.concat(existing.slice(index))
}

// A new list read replaces the base. Between reads the resource only appends
// confirmed rows. React may consume several receipts in a single render.
function incremental<T>(initial: T, append: (previous: T, batch: ArchivedConversationItem[]) => T) {
  let base: ArchivedConversationItem[] | undefined
  let length = 0
  let result = initial
  return (items: ArchivedConversationItem[], baseItems?: ArchivedConversationItem[]) => {
    if (base !== baseItems || items.length < length) {
      result = initial
      length = 0
      base = baseItems
    }
    if (length < items.length) {
      result = append(result, length ? items.slice(length) : items)
      length = items.length
    }
    return result
  }
}

type ProjectOption = { key: string; name: string }

export function archiveProjects(fallback: string) {
  const empty = { projectGroups: [] as ProjectOption[], cloudProjects: new Set<string>() }
  return incremental(empty, ({ projectGroups, cloudProjects }, batch) => {
    const existing = new Set(projectGroups.map(group => group.key))
    const incoming: ProjectOption[] = []
    const cloud = new Set(cloudProjects)
    for (const item of batch) {
      const key = itemProjectKey(item)
      if (item.source === 'cloud') cloud.add(key)
      if (existing.has(key)) continue
      existing.add(key)
      incoming.push({ key, name: projectDisplayName(item, fallback) })
    }
    return {
      projectGroups: mergeSorted(projectGroups, incoming, (a, b) => a.name.localeCompare(b.name)),
      cloudProjects: cloud,
    }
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

  return incremental<ArchivedProjectGroup[]>([], (groups, batch) => {
    const changed = new Map<string, ArchivedProjectGroup>()
    for (const item of batch) {
      if (source !== 'all' && item.source !== source) continue
      const key = itemProjectKey(item)
      if (projectKey !== 'all' && key !== projectKey) continue
      if (!matchesSearch(item, search)) continue
      const group = changed.get(key)
      if (group) group.items.push(item)
      else changed.set(key, { key, name: projectDisplayName(item, fallback), items: [item] })
    }
    if (!changed.size) return groups
    for (const group of changed.values()) group.items.sort(compare)
    const unchanged: ArchivedProjectGroup[] = []
    for (const group of groups) {
      const delta = changed.get(group.key)
      if (!delta) unchanged.push(group)
      else
        changed.set(group.key, {
          ...group,
          items: mergeSorted(group.items, delta.items, compare, true),
        })
    }
    return mergeSorted(unchanged, Array.from(changed.values()), (a, b) =>
      compare(a.items[0], b.items[0])
    )
  })
}
