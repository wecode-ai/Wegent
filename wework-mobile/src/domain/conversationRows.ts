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
  collapsed: ReadonlySet<string>,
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
    expanded: !collapsed.has(group.key),
    left: buildTree(groups, collapsed, positions, start, index),
    right: buildTree(groups, collapsed, positions, index + 1, end),
  })
}

function toggle(node: ProjectNode, index: number): ProjectNode {
  if (index === node.index) return counted({ ...node, expanded: !node.expanded })
  const side = index < node.index ? 'left' : 'right'
  return counted({ ...node, [side]: toggle(node[side]!, index) })
}

function collectCollapsed(node: ProjectNode | undefined, keys: Set<string>) {
  if (!node) return
  if (node.expanded) keys.delete(node.group.key)
  else keys.add(node.group.key)
  collectCollapsed(node.left, keys)
  collectCollapsed(node.right, keys)
}

export interface ProjectRows {
  groups: ConversationListPresentation
  collapsed: ReadonlySet<string>
  positions: ReadonlyMap<string, number>
  pinned?: ProjectNode
  projects?: ProjectNode
}

export function buildProjectRows(
  groups: ConversationListPresentation,
  previous?: ProjectRows
): ProjectRows {
  // Preserve the choices for projects temporarily hidden by a device or search filter.
  const collapsed = new Set(previous?.collapsed)
  collectCollapsed(previous?.pinned, collapsed)
  collectCollapsed(previous?.projects, collapsed)
  const positions = new Map<string, number>()
  return {
    groups,
    collapsed,
    positions,
    pinned: buildTree(groups.pinnedProjects, collapsed, positions),
    projects: buildTree(groups.projects, collapsed, positions),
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
  | { type: 'conversation'; conversation: ConversationItem }

export function projectRowAt(node: ProjectNode, offset: number): ConversationRow {
  const local = offset - (node.left?.count ?? 0)
  if (local < 0) return projectRowAt(node.left!, offset)
  if (local === 0) return { type: 'project', group: node.group, expanded: node.expanded }
  const children = node.expanded ? node.group.conversations.length : 0
  if (local <= children)
    return { type: 'conversation', conversation: node.group.conversations[local - 1]! }
  return projectRowAt(node.right!, local - children - 1)
}
