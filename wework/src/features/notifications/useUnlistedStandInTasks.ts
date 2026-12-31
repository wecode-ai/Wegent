import { isStandInIdentityTask } from '@/lib/runtime-task-visibility'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  createUnlistedStandInTasksSource,
  isStandInNotificationTask,
} from './unlistedStandInTasksSource'
import type { StandInExecutorApi } from '@/api/standIn'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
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
    loaded: { values(): Iterable<RuntimeTaskReminderItem> },
    tasks: RuntimeTaskLifecycleStoreSnapshot['tasks'],
    visible: ReadonlySet<string>
  ) => {
    let next: RuntimeTaskReminderItem[] | undefined
    for (let index = 0; index < items.length; index++) {
      const item = items[index]
      const row = projectRow(item, tasks.get(item.key))
      if (row === item) continue
      next ??= items.slice()
      next[index] = row
    }
    for (const item of loaded.values()) {
      if (visible.has(item.key)) continue
      const lifecycle = tasks.get(item.key)
      if (!lifecycle) continue
      next ??= items.slice()
      next.push(projectRow(item, lifecycle))
    }
    const rows = next ?? items
    const previous = previousRows
    if (
      previous &&
      previous.length === rows.length &&
      rows.every((row, index) => row === previous[index])
    )
      return previous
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
      const visit = (task: ReturnType<typeof store.getTask>, live = false) => {
        if (!task || visible.has(task.key) || !needsStandInLookup(task.task)) return
        source.discover([
          {
            key: task.key,
            live,
            directIdentity: !!task.task && isStandInIdentityTask(task.task),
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
        // Bulk workspace snapshots must not fill the queue for individual task events.
        const live = keys.size === 1
        previousTasks = store.getSnapshot().tasks
        for (const key of keys) {
          const task = tasks.get(key)
          if (task) visit(task, live)
          else source.remove(key)
        }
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
) {
  const source = useMemo(() => createStandInDiscovery(store, reader), [store, reader])
  const projection = useMemo(() => createReminderProjection(), [])
  const visible = useMemo(() => new Set(items.map(item => item.key)), [items])
  const subscribe = useCallback(
    (notify: () => void) => source.subscribe(notify, visible),
    [source, visible]
  )
  const { loaded, pendingIdentityKeys } = useSyncExternalStore(
    subscribe,
    source.getSnapshot,
    source.getSnapshot
  )

  const rows = useMemo(
    () => projection(items, loaded, snapshot.tasks, visible),
    [projection, items, loaded, snapshot.tasks, visible]
  )
  return { rows, loaded, pendingIdentityKeys }
}
