import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  createUnlistedStandInTasksSource,
  isStandInNotificationTask,
} from './unlistedStandInTasksSource'
import type { StandInExecutorApi } from '@/api/standIn'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import {
  createIssueChanges,
  EMPTY_ISSUES,
  indexRunningIssues,
  runningIssueKey,
  runningIssuesFor,
} from './projectIssueIndex'
import type {
  RuntimeTaskLifecycleStore,
  RuntimeTaskLifecycleStoreSnapshot,
} from '@/features/workbench/runtimeTaskLifecycle'

function createReminderProjection() {
  // Cache immutable rows by both inputs so an interrupted render cannot replace another pair.
  const projected = new WeakMap<RuntimeTaskReminderItem, WeakMap<object, RuntimeTaskReminderItem>>()
  const missingLifecycle = {}
  let previousRows: RuntimeTaskReminderItem[] | undefined
  const projectRow = (
    item: RuntimeTaskReminderItem,
    lifecycle: RuntimeTaskReminderItem['lifecycle']
  ) => {
    if (item.lifecycle === lifecycle) return item
    let byLifecycle = projected.get(item)
    if (!byLifecycle) {
      byLifecycle = new WeakMap()
      projected.set(item, byLifecycle)
    }
    const key = lifecycle ?? missingLifecycle
    const cached = byLifecycle.get(key)
    if (cached) return cached
    const next = { ...item, lifecycle }
    byLifecycle.set(key, next)
    return next
  }
  return (
    items: RuntimeTaskReminderItem[],
    loaded: ReadonlyMap<string, RuntimeTaskReminderItem>,
    tasks: RuntimeTaskLifecycleStoreSnapshot['tasks'],
    visible: ReadonlySet<string>
  ) => {
    const previous = previousRows
    const previousListed = previous ? runningIssuesFor(previous).listed : EMPTY_ISSUES
    let issues: ReturnType<typeof createIssueChanges<RuntimeTaskReminderItem['task']>> | undefined
    let unchanged = true
    function track(index: number, row: RuntimeTaskReminderItem) {
      const old = previous?.[index]
      if (row === old) return
      unchanged = false
      if (old?.task === row.task) return
      issues ??= createIssueChanges(previousListed, runningIssueKey)
      issues.replace(old?.task, row.task)
    }
    let next: RuntimeTaskReminderItem[] | undefined
    for (let index = 0; index < items.length; index++) {
      const item = items[index]
      const row = projectRow(item, tasks.get(item.key))
      track(index, row)
      if (row === item) continue
      next ??= items.slice()
      next[index] = row
    }
    for (const item of loaded.values()) {
      if (visible.has(item.key)) continue
      const lifecycle = tasks.get(item.key)
      if (!lifecycle) continue
      next ??= items.slice()
      const row = projectRow(item, lifecycle)
      track(next.length, row)
      next.push(row)
    }
    const rows = next ?? items
    if (previous) {
      if (unchanged && previous.length === rows.length) return previous
      if (rows.length < previous.length) {
        issues ??= createIssueChanges(previousListed, runningIssueKey)
        for (let i = rows.length; i < previous.length; i++)
          issues.replace(previous[i].task, undefined)
      }
    }
    indexRunningIssues(rows, issues ? issues.finish() : previousListed)
    previousRows = rows
    return rows
  }
}

function needsStandInLookup(task: RuntimeTaskReminderItem['task'] | null): boolean {
  const handle = task?.runtimeHandle
  // Native task summaries preserve the origin used by readTask.
  if (
    !task ||
    task.cachedProjection ||
    task.optimistic ||
    !handle ||
    !Object.hasOwn(handle, 'threadId')
  )
    return true
  return isStandInNotificationTask(task)
}

function createStandInDiscovery(
  store: RuntimeTaskLifecycleStore,
  reader?: Pick<StandInExecutorApi, 'readTask'>
) {
  const source = createUnlistedStandInTasksSource(reader)
  let previousTasks: RuntimeTaskLifecycleStoreSnapshot['tasks'] | undefined
  let previousVisible: ReadonlySet<string> | undefined
  let subscriptionRevision = 0
  return {
    getSnapshot: source.getSnapshot,
    subscribe(notify: () => void, visible: ReadonlySet<string>) {
      const stopSource = source.subscribe(notify, [])
      if (!reader) return stopSource
      const revision = ++subscriptionRevision
      const visit = (task: ReturnType<typeof store.getTask>) => {
        if (!task || visible.has(task.key) || !needsStandInLookup(task.task)) return
        source.discover([
          {
            key: task.key,
            address: task.address,
            signature: JSON.stringify([
              task.execution.phase,
              task.turn.id,
              task.turn.latestId,
              task.turn.outcome,
              task.interactionStatus,
              task.task?.updatedAt,
            ]),
          },
        ])
      }
      const stopChanges = store.subscribeTaskChanges((keys, _previous, tasks) => {
        previousTasks = store.getSnapshot().tasks
        for (const key of keys) visit(tasks.get(key) ?? null)
      })
      const tasks = store.getSnapshot().tasks
      if (tasks !== previousTasks) {
        // Seed on attachment, including any changes that arrived while detached.
        for (const task of tasks.values()) visit(task)
      } else if (previousVisible && previousVisible !== visible) {
        for (const key of previousVisible) {
          if (!visible.has(key)) visit(tasks.get(key) ?? null)
        }
      }
      previousTasks = tasks
      previousVisible = visible
      return () => {
        stopChanges()
        stopSource()
        queueMicrotask(() => {
          if (subscriptionRevision === revision) previousTasks = undefined
        })
      }
    },
  }
}

/** Sidebar project filters must not hide executions from collaboration notifications. */
export function useUnlistedStandInTasks(
  items: RuntimeTaskReminderItem[],
  snapshot: RuntimeTaskLifecycleStoreSnapshot,
  store: RuntimeTaskLifecycleStore,
  reader?: Pick<StandInExecutorApi, 'readTask'>
): RuntimeTaskReminderItem[] {
  const source = useMemo(() => createStandInDiscovery(store, reader), [store, reader])
  const projection = useMemo(() => createReminderProjection(), [])
  const visible = useMemo(() => new Set(items.map(item => item.key)), [items])
  const subscribe = useCallback(
    (notify: () => void) => source.subscribe(notify, visible),
    [source, visible]
  )
  const loaded = useSyncExternalStore(subscribe, source.getSnapshot, source.getSnapshot)

  return useMemo(
    () => projection(items, loaded, snapshot.tasks, visible),
    [projection, items, loaded, snapshot.tasks, visible]
  )
}
