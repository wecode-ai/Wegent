import type { RuntimeTaskSummary } from '@/types/runtime'
import { runningIssueKey } from './pendingRuntime'

// Multiple tasks can be active on one issue. Only transitions to/from zero affect visibility.
export function pendingIssueActivity() {
  const tasks = new Map<string, string>()
  const counts = new Map<string, number>()
  const running = new Set<string>()
  let indexed: ReadonlyMap<string, RuntimeTaskSummary> | undefined

  function update(key: string, value?: boolean) {
    const task = indexed?.get(key)
    if (!task) return false
    const issue = runningIssueKey(task, value)
    const previous = tasks.get(key)
    if (previous === issue) return false
    if (previous) {
      tasks.delete(key)
      const count = counts.get(previous)! - 1
      if (count) counts.set(previous, count)
      else {
        counts.delete(previous)
        running.delete(previous)
        return previous
      }
    }
    if (!issue) return false
    tasks.set(key, issue)
    const count = counts.get(issue) ?? 0
    counts.set(issue, count + 1)
    running.add(issue)
    return count === 0 && issue
  }

  function sync(
    next: ReadonlyMap<string, RuntimeTaskSummary>,
    statuses: ReadonlyMap<string, boolean>
  ) {
    if (indexed === next) return false
    indexed = next
    const hadRunning = running.size > 0
    tasks.clear()
    counts.clear()
    running.clear()
    for (const key of next.keys()) update(key, statuses.get(key))
    return hadRunning || !!running.size
  }
  return { running, sync, update }
}
