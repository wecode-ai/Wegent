import type { CollaborationIssue } from '../types'

const issueChildrenBySnapshot = new WeakMap<
  CollaborationIssue[],
  Map<string, CollaborationIssue[]>
>()

export function indexIssueChildren(issues: CollaborationIssue[]) {
  const cached = issueChildrenBySnapshot.get(issues)
  if (cached) return cached

  const byParent = new Map<string, CollaborationIssue[]>()
  for (const issue of issues) {
    if (!issue.parent_id) continue
    const children = byParent.get(issue.parent_id)
    if (children) children.push(issue)
    else byParent.set(issue.parent_id, [issue])
  }
  issueChildrenBySnapshot.set(issues, byParent)
  return byParent
}

function* walkIssueSubtrees(
  byParent: Map<string, CollaborationIssue[]>,
  roots: CollaborationIssue[]
) {
  const visited = new Set<string>()
  const pending = [...roots]
  for (const issue of pending) {
    if (visited.has(issue.id)) continue
    visited.add(issue.id)
    yield issue
    for (const child of byParent.get(issue.id) ?? []) pending.push(child)
  }
}

/** A board snapshot owns its own subtree, even when the root has an external parent. */
export function collectIssueSubtreeIds(issues: CollaborationIssue[], rootId: string) {
  const byParent = indexIssueChildren(issues)
  const ids = new Set([rootId])
  for (const issue of walkIssueSubtrees(byParent, byParent.get(rootId) ?? [])) ids.add(issue.id)
  return ids
}

/** Archiving an ancestor already archives its entire subtree. */
export function issueArchiveRoots(
  issues: CollaborationIssue[],
  targets: CollaborationIssue[]
): CollaborationIssue[] {
  if (targets.length < 2 || targets.every(target => !target.parent_id)) return targets
  const byParent = indexIssueChildren(issues)
  const children = targets.flatMap(target => byParent.get(target.id) ?? [])
  const covered = new Set(Array.from(walkIssueSubtrees(byParent, children), issue => issue.id))
  return targets.filter(target => !covered.has(target.id))
}

/** Prepare readable descendants without requesting private Issue bindings. */
export function createIssueArchivePreparation(
  issues: CollaborationIssue[],
  onPrepare: (issue: CollaborationIssue) => Promise<void>
) {
  const byParent = indexIssueChildren(issues)
  return async (root: CollaborationIssue) => {
    for (const issue of walkIssueSubtrees(byParent, [root])) {
      if (issue.can_view_detail !== false) await onPrepare(issue)
    }
  }
}
