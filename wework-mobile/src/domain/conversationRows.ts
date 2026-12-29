import {
  getNextRuntimeSidebarTaskVisibleLimit,
  RUNTIME_PROJECT_TASK_EXPAND_STEP as expandStep,
  RUNTIME_PROJECT_TASK_PREVIEW_LIMIT as previewLimit,
} from '../../../packages/chat-core/src/runtime-sidebar'
import type { ConversationItem } from '@/types/runtime'
import type {
  ConversationListPresentation,
  ConversationProjectGroup,
  ProjectConversationPosition,
} from './conversationList'

interface ProjectView {
  expanded: boolean
  limit: number
}

const defaultView: ProjectView = { expanded: false, limit: previewLimit }
const searchView: ProjectView = { expanded: true, limit: previewLimit }

// Keep the leading conversations in place and index only the active rows beyond them.
// The current conversation, if otherwise hidden, belongs at its original position.
function preview(
  group: ConversationProjectGroup,
  limit: number,
  searching: boolean,
  selection?: ProjectConversationPosition
) {
  const { conversations, activeIndices } = group
  const total = conversations.length
  const leading = searching ? total : Math.min(limit, total)
  let firstActive = 0
  let end = activeIndices.length
  while (firstActive < end) {
    const mid = Math.floor((firstActive + end) / 2)
    if (activeIndices[mid]! < leading) firstActive = mid + 1
    else end = mid
  }
  const selected = selection && selection.index >= leading ? selection : undefined
  const count = leading + activeIndices.length - firstActive + Number(!!selected)
  const more = count < total
  const less = !searching && count > previewLimit + activeIndices.length + Number(!!selection)
  return { leading, firstActive, selected, count, more, less }
}

// Each subtree counts visible rows, so a toggle copies only the path to one project.
interface ProjectNode {
  group: ConversationProjectGroup
  index: number
  view: ProjectView
  preview: ReturnType<typeof preview>
  count: number
  left?: ProjectNode
  right?: ProjectNode
}

function counted(node: Omit<ProjectNode, 'count'>): ProjectNode {
  const { count, more, less } = node.preview
  const children = node.view.expanded ? count + Number(more || less) : 0
  return { ...node, count: (node.left?.count ?? 0) + 1 + children + (node.right?.count ?? 0) }
}

function buildTree(
  groups: ConversationProjectGroup[],
  views: ReadonlyMap<string, ProjectView>,
  positions: Map<string, number>,
  searching: boolean,
  start = 0,
  end = groups.length
): ProjectNode | undefined {
  if (start >= end) return undefined
  const index = Math.floor((start + end) / 2)
  const group = groups[index]!
  positions.set(group.key, index)
  const view = views.get(group.key) ?? (searching ? searchView : defaultView)
  return counted({
    group,
    index,
    view,
    preview: preview(group, view.limit, searching),
    left: buildTree(groups, views, positions, searching, start, index),
    right: buildTree(groups, views, positions, searching, index + 1, end),
  })
}

export interface ProjectRows {
  groups: ConversationListPresentation
  scope: string
  views: ReadonlyMap<string, ProjectView>
  search?: { query: string; views: ReadonlyMap<string, ProjectView> }
  positions: ReadonlyMap<string, number>
  pinned?: ProjectNode
  projects?: ProjectNode
}

// Snapshot only when rebuilding the tree, never on a project or section tap.
// Retain choices for projects temporarily hidden by a device or search filter.
function snapshotChoices(rows: ProjectRows) {
  const views = new Map(rows.search?.views ?? rows.views)
  const defaults = rows.search ? searchView : defaultView
  function visit(node: ProjectNode | undefined) {
    if (!node) return
    if (node.view.expanded === defaults.expanded && node.view.limit === defaults.limit)
      views.delete(node.group.key)
    else views.set(node.group.key, node.view)
    visit(node.left)
    visit(node.right)
  }
  visit(rows.pinned)
  visit(rows.projects)
  return views
}

export function buildProjectRows(
  groups: ConversationListPresentation,
  previous?: ProjectRows,
  query = '',
  scope = ''
): ProjectRows {
  const prior = previous?.scope === scope ? previous : undefined
  const views = !prior
    ? new Map<string, ProjectView>()
    : prior.search
      ? prior.views
      : snapshotChoices(prior)
  // Searching reveals all matches without overwriting normal expansion or preview limits.
  const search = groups.searching
    ? {
        query,
        views:
          prior?.search?.query === query ? snapshotChoices(prior) : new Map<string, ProjectView>(),
      }
    : undefined
  const current = search?.views ?? views
  const positions = new Map<string, number>()
  return {
    groups,
    scope,
    views,
    search,
    positions,
    pinned: buildTree(groups.pinnedProjects, current, positions, groups.searching),
    projects: buildTree(groups.projects, current, positions, groups.searching),
  }
}

function updateProject(
  rows: ProjectRows,
  key: string,
  change: (node: ProjectNode) => ProjectNode
): ProjectRows {
  const index = rows.positions.get(key)
  if (index === undefined) return rows
  const section = rows.groups.pinnedProjects[index]?.key === key ? 'pinned' : 'projects'
  const update = (node: ProjectNode): ProjectNode => {
    if (index === node.index) return counted(change(node))
    const side = index < node.index ? 'left' : 'right'
    return counted({ ...node, [side]: update(node[side]!) })
  }
  return { ...rows, [section]: update(rows[section]!) }
}

export function toggleProjectRow(rows: ProjectRows, key: string): ProjectRows {
  return updateProject(rows, key, node => ({
    ...node,
    view: { ...node.view, expanded: !node.view.expanded },
  }))
}

export function resizeProjectPreview(
  rows: ProjectRows,
  key: string,
  limit = previewLimit
): ProjectRows {
  return updateProject(rows, key, node => ({
    ...node,
    view: { ...node.view, limit },
    preview: preview(node.group, limit, rows.groups.searching),
  }))
}

export function revealSelectedConversation(
  rows: ProjectRows,
  address: ConversationItem['address'] | null
): ProjectRows {
  const selected =
    address && rows.groups.previewPositions.get(address.deviceId)?.get(address.taskId)
  if (!selected) return rows
  return updateProject(rows, selected.projectKey, node => ({
    ...node,
    preview: preview(node.group, node.view.limit, rows.groups.searching, selected),
  }))
}

export type ConversationRow =
  | { type: 'project'; group: ConversationProjectGroup; expanded: boolean }
  | { type: 'preview'; group: ConversationProjectGroup; nextLimit?: number; less: boolean }
  | {
      type: 'conversation'
      conversation: ConversationItem
      projectKey?: string
      childIndex?: number
    }

function conversationIndex(node: ProjectNode, index: number): number {
  const { leading, firstActive, selected } = node.preview
  if (index < leading) return index
  const active = firstActive + index - leading
  if (selected && active === selected.activeBefore) return selected.index
  const offset = selected && active > selected.activeBefore ? active - 1 : active
  return node.group.activeIndices[offset]!
}

// Skip complete steps already visible through selection or activity. Once a row
// differs from its original index, every following row also has a gap before it.
function nextPreviewLimit(node: ProjectNode) {
  const { leading, count } = node.preview
  let low = 0
  let high = Math.floor((count - leading) / expandStep)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const last = leading + mid * expandStep - 1
    if (conversationIndex(node, last) === last) low = mid
    else high = mid - 1
  }
  return getNextRuntimeSidebarTaskVisibleLimit(
    leading + low * expandStep,
    node.group.conversations.length
  )
}

export function projectRowAt(node: ProjectNode, offset: number): ConversationRow {
  const local = offset - (node.left?.count ?? 0)
  if (local < 0) return projectRowAt(node.left!, offset)
  const { group, view, preview } = node
  if (local === 0) return { type: 'project', group, expanded: view.expanded }
  const children = view.expanded ? preview.count : 0
  if (local <= children)
    return {
      type: 'conversation',
      conversation: group.conversations[conversationIndex(node, local - 1)]!,
      projectKey: group.key,
      childIndex: local - 1,
    }
  const controls = view.expanded && (preview.more || preview.less)
  if (controls && local === children + 1)
    return {
      type: 'preview',
      group,
      nextLimit: preview.more ? nextPreviewLimit(node) : undefined,
      less: preview.less,
    }
  return projectRowAt(node.right!, local - children - Number(controls) - 1)
}
