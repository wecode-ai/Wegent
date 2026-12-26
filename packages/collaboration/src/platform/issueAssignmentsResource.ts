import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { SharedWorkspaceAssignmentsApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationAssignment, CollaborationIssue } from '../types'

type Assignments = Record<string, CollaborationAssignment[]>
const EMPTY_ASSIGNMENTS: CollaborationAssignment[] = []
const EMPTY_SNAPSHOT: Assignments = {}

function assignmentChanged(previous: CollaborationIssue, next: CollaborationIssue) {
  return (
    previous.assignee_user_id !== next.assignee_user_id ||
    (previous.assignee_agent_id ?? null) !== (next.assignee_agent_id ?? null) ||
    (previous.assignee_team_id ?? null) !== (next.assignee_team_id ?? null) ||
    (previous.assignee_group_id ?? null) !== (next.assignee_group_id ?? null) ||
    (previous.assignment_history?.length ?? 0) !== (next.assignment_history?.length ?? 0) ||
    previous.assignment_history?.at(-1)?.at !== next.assignment_history?.at(-1)?.at
  )
}

/** Each issue owns its read so a committed mutation only invalidates that issue. */
export function createIssueAssignmentsCatalog(api: SharedWorkspaceAssignmentsApi | undefined) {
  const resources = new Map<string, ReturnType<typeof createResource>>()
  const active = new Map<string, { issue: CollaborationIssue; release: () => void }>()
  let observer: { listener: () => void } | null = null
  let snapshot: Assignments = EMPTY_SNAPSHOT
  function createResource(id: string) {
    return createAsyncResource(id, () => api?.list(id) ?? Promise.resolve([]), {
      refreshOnSubscribe: true,
    })
  }
  function resource(id: string) {
    let current = resources.get(id)
    if (!current) {
      current = createResource(id)
      resources.set(id, current)
    }
    return current
  }
  function reconcile(issues: readonly CollaborationIssue[]) {
    const currentIds = new Set<string>()
    let membershipChanged = false
    for (const issue of issues) {
      const { id } = issue
      if (currentIds.has(id)) continue
      currentIds.add(id)
      const selected = active.get(id)
      if (selected) {
        if (api && selected.issue !== issue && assignmentChanged(selected.issue, issue)) {
          void resource(id).reload()
        }
        selected.issue = issue
        continue
      }
      const entry = resource(id)
      const release = entry.subscribe(() => {
        const assignments = entry.getSnapshot().data ?? EMPTY_ASSIGNMENTS
        if (!active.has(id) || snapshot[id] === assignments) return
        snapshot = { ...snapshot, [id]: assignments }
        observer?.listener()
      })
      active.set(id, { issue, release })
      membershipChanged = true
    }
    for (const [id, selected] of active) {
      if (currentIds.has(id)) continue
      active.delete(id)
      selected.release()
      membershipChanged = true
    }
    if (membershipChanged) {
      snapshot = Object.fromEntries(
        Array.from(active.keys(), id => [id, resource(id).getSnapshot().data ?? EMPTY_ASSIGNMENTS])
      )
      observer?.listener()
    }
  }
  return {
    select(issues: readonly CollaborationIssue[]) {
      const ids = new Set(issues.map(issue => issue.id))
      let previous: Assignments | undefined
      let selected = EMPTY_SNAPSHOT
      return () => {
        if (ids.size === 0) return EMPTY_SNAPSHOT
        if (previous === snapshot) return selected
        previous = snapshot
        selected =
          ids.size === active.size && [...ids].every(id => active.has(id))
            ? snapshot
            : Object.fromEntries(Array.from(ids, id => [id, snapshot[id] ?? EMPTY_ASSIGNMENTS]))
        return selected
      }
    },
    subscribe(issues: readonly CollaborationIssue[], listener: () => void) {
      const subscription = { listener }
      observer = subscription
      reconcile(issues)
      return () => {
        if (observer !== subscription) return
        observer = null
        // A row refresh replaces the React subscription in the same commit.
        queueMicrotask(() => {
          if (!observer) reconcile([])
        })
      }
    },
    replace(issueId: string, assignments: CollaborationAssignment[]) {
      if (active.has(issueId)) resource(issueId).update(() => assignments)
    },
  }
}
