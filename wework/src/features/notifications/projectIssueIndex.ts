import { BTreeEx } from 'sorted-btree/extended/index.js'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import type { RuntimeInteraction } from './runtimeInteractions'

export function issueKey(store: string, projectId: string | number, itemId: string) {
  return JSON.stringify([store, String(projectId), itemId])
}

type Task = RuntimeTaskReminderItem['task']
export function runningIssueKey(task: Task) {
  const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
  const itemId = origin?.loopItemId
  if (!origin || typeof itemId !== 'string' || !isRuntimeTaskExecutionRunning(task))
    return undefined
  return issueKey(
    origin.projectStore === 'local' ? 'local' : 'backend',
    String(origin.cloudProjectId),
    itemId
  )
}

export function questionIssueKey(project: RuntimeInteraction['project']) {
  return project && issueKey(project.store, project.projectId, project.issueId)
}

export const EMPTY_ISSUES = new BTreeEx<string, number>()
export type IssueCounts = typeof EMPTY_ISSUES

function adjust<K>(changes: Map<K, number>, key: K, delta: number) {
  const count = (changes.get(key) ?? 0) + delta
  if (count) changes.set(key, count)
  else changes.delete(key)
}

// Cancel moved inputs by identity before reading origins. Several remaining
// tasks or questions may still cancel out because they suppress the same issue.
export function createIssueChanges<T>(
  counts: IssueCounts,
  keyFor: (input: T) => string | undefined
) {
  let inputs: Map<T, number> | undefined
  return {
    replace(before: T | undefined, after: T | undefined) {
      if (before === after) return
      inputs ??= new Map()
      if (before !== undefined) adjust(inputs, before, -1)
      if (after !== undefined) adjust(inputs, after, 1)
    },
    finish() {
      if (!inputs?.size) return counts
      const deltas = new Map<string, number>()
      for (const [input, delta] of inputs) {
        const key = keyFor(input)
        if (key !== undefined) adjust(deltas, key, delta)
      }
      if (!deltas.size) return counts
      const next = counts.clone()
      for (const [key, delta] of deltas) {
        const count = (next.get(key) ?? 0) + delta
        if (count) next.set(key, count)
        else next.delete(key)
      }
      return next
    },
  }
}

// Pending interactions are already visited by their producer, before sorting.
export function createIssueProjection<T>(keyFor: (input: T) => string | undefined) {
  const previous: T[] = []
  let counts = EMPTY_ISSUES
  return () => {
    let changes: ReturnType<typeof createIssueChanges<T>> | undefined
    let length = 0
    return {
      visit(input: T) {
        const index = length++
        if (index < previous.length && previous[index] === input) return
        changes ??= createIssueChanges(counts, keyFor)
        changes.replace(previous[index], input)
        previous[index] = input
      },
      finish() {
        if (previous.length > length) {
          changes ??= createIssueChanges(counts, keyFor)
          while (previous.length > length) changes.replace(previous.pop(), undefined)
        }
        if (changes) counts = changes.finish()
        return counts
      },
    }
  }
}

// The listed and extra interaction rows are published as one immutable array.
// Keep their indexes separate so that changing either does not rebuild the other.
type Rows = RuntimeTaskReminderItem[]
const runningIssues = new WeakMap<Rows, { listed: IssueCounts; extra: IssueCounts }>()

export function indexRunningIssues(rows: Rows, listed: IssueCounts, extra = EMPTY_ISSUES) {
  runningIssues.set(rows, { listed, extra })
}

export function runningIssuesFor(rows: Rows) {
  const indexed = runningIssues.get(rows)
  if (indexed) return indexed
  // Standalone TaskSource snapshots have no workbench producer. Index once.
  const issues = createIssueChanges(EMPTY_ISSUES, runningIssueKey)
  for (const row of rows) issues.replace(undefined, row.task)
  const result = { listed: issues.finish(), extra: EMPTY_ISSUES }
  runningIssues.set(rows, result)
  return result
}
