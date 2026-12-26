import { indexIssueChildren } from '../issue-archive/prepareIssueArchive'
import { indexedIssue } from '../workspace-controller/issueReadState'
import type { CollaborationIssue } from '../types'

const noChildren: CollaborationIssue[] = []

/** Only an authorized detail projection may introduce rows from another project. */
export function issueHierarchy(
  item: CollaborationIssue | null,
  allItems: CollaborationIssue[],
  newChildren: CollaborationIssue[] = noChildren,
  parentId = item?.parent_id
) {
  const direct = new Map<string, CollaborationIssue>()
  if (item) {
    for (const row of newChildren) {
      if (row.parent_id === item.id && row.cloud_project_id === item.cloud_project_id)
        direct.set(row.id, row)
    }
    for (const row of item.related_issues ?? []) {
      if (row.cloud_project_id !== item.cloud_project_id && row.can_view_detail !== true) continue
      if (row.id !== item.parent_id && row.parent_id !== item.id) continue
      direct.set(row.id, row)
    }
    for (const row of indexIssueChildren(allItems).get(item.id) ?? []) {
      if (row.cloud_project_id === item.cloud_project_id && !direct.has(row.id))
        direct.set(row.id, row)
    }
  }
  const childItems: CollaborationIssue[] = []
  const childProgress = { approval: 0, active: 0, idle: 0, done: 0 }
  function resolve(id: string) {
    const listed = indexedIssue(allItems, id)
    const detail = direct.get(id)
    const local = !item || listed?.cloud_project_id === item.cloud_project_id ? listed : undefined
    if (local?.can_view_detail === false || local?.archived_at) return
    const row = !local || (detail && detail.version > local.version) ? detail : local
    return row?.can_view_detail === false || row?.archived_at ? undefined : row
  }
  for (const id of direct.keys()) {
    const child = resolve(id)
    if (!child || child.parent_id !== item?.id) continue
    childItems.push(child)
    if (child.status === 'completed') childProgress.done++
    else if (child.status === 'in_progress' || child.status === 'in_review') childProgress.active++
    else childProgress.idle++
  }
  return { parentItem: parentId ? resolve(parentId) : undefined, childItems, childProgress }
}
