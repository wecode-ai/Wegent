import type { ConversationItem } from '@/types/runtime'
import type { ConversationListPresentation, ConversationProjectGroup } from './conversationList'

// Each subtree counts visible rows, so a toggle copies only the path to one project.
// Conversations stay in their original arrays, even for a fully expanded section.
interface ProjectNode {
  group: ConversationProjectGroup
  index: number
  expanded: boolean
  count: number
  left?: ProjectNode
  right?: ProjectNode
}

function counted(node: Omit<ProjectNode, 'count'>): ProjectNode {
  const children = node.expanded ? node.group.conversations.length : 0
  return { ...node, count: (node.left?.count ?? 0) + 1 + children + (node.right?.count ?? 0) }
}

function buildTree(
  groups: ConversationProjectGroup[],
  isExpanded: (key: string) => boolean,
  positions: Map<string, number>,
  start = 0,
  end = groups.length
): ProjectNode | undefined {
  if (start >= end) return undefined
  const index = Math.floor((start + end) / 2)
  const group = groups[index]!
  positions.set(group.key, index)
  return counted({
    group,
    index,
    expanded: isExpanded(group.key),
    left: buildTree(groups, isExpanded, positions, start, index),
    right: buildTree(groups, isExpanded, positions, index + 1, end),
  })
}

function toggle(node: ProjectNode, index: number): ProjectNode {
  if (index === node.index) return counted({ ...node, expanded: !node.expanded })
  const side = index < node.index ? 'left' : 'right'
  return counted({ ...node, [side]: toggle(node[side]!, index) })
}

export interface ProjectRows {
  groups: ConversationListPresentation
  scope: string
  expandedKeys: ReadonlySet<string>
  search?: { query: string; collapsedKeys: ReadonlySet<string> }
  positions: ReadonlyMap<string, number>
  pinned?: ProjectNode
  projects?: ProjectNode
}

// Snapshot only when rebuilding the tree, never on a project or section tap.
// Retain choices for projects temporarily hidden by a device or search filter.
function snapshotChoices(rows: ProjectRows): ReadonlySet<string> {
  const keys = new Set(rows.search?.collapsedKeys ?? rows.expandedKeys)
  const defaultExpanded = Boolean(rows.search)
  function visit(node: ProjectNode | undefined) {
    if (!node) return
    if (node.expanded === defaultExpanded) keys.delete(node.group.key)
    else keys.add(node.group.key)
    visit(node.left)
    visit(node.right)
  }
  visit(rows.pinned)
  visit(rows.projects)
  return keys
}

export function buildProjectRows(
  groups: ConversationListPresentation,
  previous?: ProjectRows,
  query = '',
  scope = ''
): ProjectRows {
  const prior = previous?.scope === scope ? previous : undefined
  const expandedKeys = !prior
    ? new Set<string>()
    : prior.search
      ? prior.expandedKeys
      : snapshotChoices(prior)
  // Search reveals matches without overwriting the normal project expansion state.
  const search = query
    ? {
        query,
        collapsedKeys: prior?.search?.query === query ? snapshotChoices(prior) : new Set<string>(),
      }
    : undefined
  const isExpanded = (key: string) =>
    search ? !search.collapsedKeys.has(key) : expandedKeys.has(key)
  const positions = new Map<string, number>()
  return {
    groups,
    scope,
    expandedKeys,
    search,
    positions,
    pinned: buildTree(groups.pinnedProjects, isExpanded, positions),
    projects: buildTree(groups.projects, isExpanded, positions),
  }
}

export function toggleProjectRow(rows: ProjectRows, key: string): ProjectRows {
  const index = rows.positions.get(key)
  if (index === undefined) return rows
  const section = rows.groups.pinnedProjects[index]?.key === key ? 'pinned' : 'projects'
  return { ...rows, [section]: toggle(rows[section]!, index) }
}

export type ConversationRow =
  | { type: 'project'; group: ConversationProjectGroup; expanded: boolean }
  | {
      type: 'conversation'
      conversation: ConversationItem
      projectKey?: string
      childIndex?: number
    }

export function projectRowAt(node: ProjectNode, offset: number): ConversationRow {
  const local = offset - (node.left?.count ?? 0)
  if (local < 0) return projectRowAt(node.left!, offset)
  if (local === 0) return { type: 'project', group: node.group, expanded: node.expanded }
  const children = node.expanded ? node.group.conversations.length : 0
  if (local <= children)
    return {
      type: 'conversation',
      conversation: node.group.conversations[local - 1]!,
      projectKey: node.group.key,
      childIndex: local - 1,
    }
  return projectRowAt(node.right!, local - children - 1)
}
