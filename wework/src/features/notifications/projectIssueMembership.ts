import { BTreeEx } from 'sorted-btree/extended/index.js'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import { RuntimeTaskSnapshotIndex } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskSnapshotIndex'
import type { RuntimeTaskLifecycleSnapshot } from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import type { RuntimeWorkListResponse } from '@/types/api'

export type ProjectIssueKeys = BTreeEx<string, true>
export const EMPTY_ISSUE_KEYS = new BTreeEx<string, true>()
EMPTY_ISSUE_KEYS.freeze()
export function issueKey(store: string, projectId: string | number, itemId: string) {
  return JSON.stringify([store, String(projectId), itemId])
}

/** Build the delta during an authoritative inventory's existing visit to its members. */
export function createQuestionIssueIndex() {
  let members = new Set<string>()
  let keys = EMPTY_ISSUE_KEYS
  return () => {
    const next = new Set<string>()
    return {
      add(key: string) {
        if (next.has(key)) return
        next.add(key)
        if (!members.delete(key)) keys = keys.with(key, true as const)
      },
      finish() {
        for (const removed of members) keys = keys.without(removed)
        members = next
        return keys
      },
    }
  }
}

function runningIssue(task: RuntimeTaskReminderItem['task'] | null | undefined) {
  const origin = task?.runtimeHandle?.origin as Record<string, unknown> | undefined
  const itemId = origin?.loopItemId
  if (!task || !origin || typeof itemId !== 'string' || !isRuntimeTaskExecutionRunning(task))
    return undefined
  return issueKey(
    origin.projectStore === 'local' ? 'local' : 'backend',
    String(origin.cloudProjectId),
    itemId
  )
}

type ListedIssues = BTreeEx<string, string | null>
const EMPTY_LISTED_ISSUES = new BTreeEx<string, string | null>()
EMPTY_LISTED_ISSUES.freeze()
const listedIssues = new WeakMap<
  RuntimeWorkListResponse,
  { base: ListedIssues; changed: ProjectIssueKeys }
>()

/** Carry the last observed index through edits, including several edits before a render. */
export function reuseListedIssueIndex(
  before: RuntimeWorkListResponse,
  after: RuntimeWorkListResponse,
  keys?: Iterable<string>
) {
  const snapshot = listedIssues.get(before)
  if (!snapshot || before === after) return
  let changed = snapshot.changed
  if (keys) for (const key of keys) changed = changed.with(key, true as const)
  listedIssues.set(
    after,
    changed === snapshot.changed ? snapshot : { base: snapshot.base, changed }
  )
}

export function getListedIssueIndex(
  work: RuntimeWorkListResponse | null | undefined,
  rows: ReadonlyMap<string, RuntimeTaskReminderItem>
): ListedIssues {
  if (!work) return EMPTY_LISTED_ISSUES
  const snapshot = listedIssues.get(work)
  let base: ListedIssues
  if (snapshot) {
    base = snapshot.base
    if (!snapshot.changed.size) return base
    for (const key of snapshot.changed.keys()) {
      const row = rows.get(key)
      if (!row) base = base.without(key)
      else {
        const issue = runningIssue(row.task) ?? null
        if (issue !== base.get(key)) base = base.with(key, issue, true)
      }
    }
  } else {
    base = new BTreeEx()
    for (const [key, row] of rows) base.set(key, runningIssue(row.task) ?? null)
  }
  listedIssues.set(work, { base, changed: EMPTY_ISSUE_KEYS })
  return base
}

type Tasks = RuntimeTaskSnapshotIndex<RuntimeTaskLifecycleSnapshot>
type Loaded = RuntimeTaskSnapshotIndex<RuntimeTaskReminderItem>

/** Match the reminder inventory's precedence: listed, discovered stand-in, then pending input. */
export function createRunningIssueIndex() {
  let listed = EMPTY_LISTED_ISSUES
  let loaded: Loaded = new RuntimeTaskSnapshotIndex()
  let tasks: Tasks = new RuntimeTaskSnapshotIndex()
  let pending: Tasks = new RuntimeTaskSnapshotIndex()
  const byTask = new Map<string, string>()
  const counts = new Map<string, number>()
  let issues = EMPTY_ISSUE_KEYS
  return (nextListed: typeof listed, nextLoaded: Loaded, nextTasks: Tasks, nextPending: Tasks) => {
    const changes = new Set<string>()
    const visit = (key: string) => {
      changes.add(key)
    }
    if (listed !== nextListed) listed.diffAgainst(nextListed, visit, visit, visit)
    nextLoaded.visitChanges(loaded, visit)
    if (nextLoaded.size && nextTasks !== tasks)
      nextTasks.visitChanges(
        tasks,
        key => {
          if (nextLoaded.has(key)) visit(key)
        },
        false
      )
    nextPending.visitChanges(pending, visit)
    for (const key of changes) {
      const listedIssue = nextListed.get(key)
      const next =
        listedIssue === undefined
          ? runningIssue(
              (nextTasks.has(key) ? nextLoaded.get(key)?.task : undefined) ??
                nextPending.get(key)?.task
            )
          : (listedIssue ?? undefined)
      const previous = byTask.get(key)
      if (previous === next) continue
      if (previous !== undefined) {
        const count = counts.get(previous)! - 1
        if (count) counts.set(previous, count)
        else {
          counts.delete(previous)
          issues = issues.without(previous)
        }
      }
      if (next !== undefined) {
        byTask.set(key, next)
        const count = counts.get(next) ?? 0
        counts.set(next, count + 1)
        if (!count) issues = issues.with(next, true as const)
      } else byTask.delete(key)
    }
    listed = nextListed
    loaded = nextLoaded
    tasks = nextTasks
    pending = nextPending
    return issues
  }
}
