import type { ProjectBoardColumn } from './ProjectBoardBody'

export interface ParentBoardItem {
  id: string
  title: string
  parent_id: string | null
  status: string
  can_view_detail?: boolean
}

export interface ProjectBoardParentRow<T> {
  key: string
  parentId: string | null
  parent: T | null
  items: ReadonlyMap<string, readonly T[]>
  total: number
  completed: number
  running: number
}

type BoardNode = Pick<ParentBoardItem, 'id' | 'parent_id' | 'can_view_detail'>

export function indexBoardParents<T extends BoardNode>(items: readonly T[]) {
  const parents = new Map<string, T>()
  for (const item of items) {
    if (item.can_view_detail !== false) parents.set(item.id, item)
  }
  return parents
}

export function isBoardRoot(parentId: string | null, parents?: Pick<ReadonlySet<string>, 'has'>) {
  return parentId === null || (parents !== undefined && !parents.has(parentId))
}

export function buildStandardCloudBoardBreadcrumb<T extends BoardNode>(
  parents: ReadonlyMap<string, T>,
  currentParentId: string | null
) {
  const path: T[] = []
  const visited = new Set<string>()
  let current = currentParentId ? parents.get(currentParentId) : undefined
  while (current && !visited.has(current.id)) {
    path.push(current)
    visited.add(current.id)
    current = current.parent_id ? parents.get(current.parent_id) : undefined
  }
  return path.reverse()
}

/** Resolve navigation within the result set without changing any Issue's actual parent. */
export function indexBoardHierarchy<T extends BoardNode>(items: readonly T[]) {
  const children = new Map<string | null, T[]>()
  for (const item of items) {
    const siblings = children.get(item.parent_id)
    if (siblings) siblings.push(item)
    else children.set(item.parent_id, [item])
  }
  const direct = (parentId: string | null) => children.get(parentId) ?? []
  function layer(parentId: string | null, matches?: (item: T) => boolean) {
    if (parentId !== null) {
      const siblings = direct(parentId)
      return matches ? siblings.filter(matches) : siblings
    }
    const visible = matches ? items.filter(matches) : items
    const parents = new Set<string>()
    for (const item of visible) {
      if (item.can_view_detail !== false) parents.add(item.id)
    }
    return visible.filter(item => isBoardRoot(item.parent_id, parents))
  }
  return { layer, direct, size: items.length }
}

/** Group direct children without deriving progress from repeated tag projections. */
export function projectBoardParentRows<T extends ParentBoardItem>({
  items,
  currentParentId,
  columns,
  getColumnItems,
}: {
  items: readonly T[]
  currentParentId: string | null
  columns: readonly ProjectBoardColumn[]
  getColumnItems(column: ProjectBoardColumn, parentId: string | null, parent?: T): readonly T[]
}): ProjectBoardParentRow<T>[] {
  const visible = items.filter(item => item.can_view_detail !== false)
  const hierarchy = indexBoardHierarchy(visible)
  const result: ProjectBoardParentRow<T>[] = []
  const standalone = new Map<string | null, Set<string>>()
  const project = (parentId: string | null, allowed: Set<string>, parent?: T) =>
    new Map(
      columns.map(column => [
        column.key,
        getColumnItems(column, parentId, parent).filter(item => allowed.has(item.id)),
      ])
    )
  for (const parent of hierarchy.layer(currentParentId)) {
    const direct = hierarchy.direct(parent.id)
    if (!direct.length) {
      const ids = standalone.get(parent.parent_id) ?? new Set<string>()
      ids.add(parent.id)
      standalone.set(parent.parent_id, ids)
      continue
    }
    const projected = project(parent.id, new Set(direct.map(item => item.id)), parent)
    if (![...projected.values()].some(values => values.length)) continue
    result.push({
      key: `parent:${parent.id}`,
      parentId: parent.id,
      parent,
      items: projected,
      total: direct.length,
      completed: direct.filter(item => item.status === 'completed').length,
      running: direct.filter(item => item.status === 'in_progress').length,
    })
  }
  const currentParent =
    currentParentId === null ? undefined : visible.find(item => item.id === currentParentId)
  for (const [parentId, ids] of standalone) {
    const projected = project(parentId, ids, currentParent)
    if (![...projected.values()].some(values => values.length)) continue
    result.push({
      key: `standalone:${parentId ?? ''}`,
      parentId,
      parent: null,
      items: projected,
      total: ids.size,
      completed: 0,
      running: 0,
    })
  }
  return result
}
