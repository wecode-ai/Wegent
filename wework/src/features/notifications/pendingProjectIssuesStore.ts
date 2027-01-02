import {
  currentAssignmentTime,
  isOpenHomeAssignment,
  OrderedItemList,
} from '@wegent/collaboration/platform'
import type { CloudMyWorkItem } from '@/api/deliveries'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'

export interface PendingProjectIssue {
  item: CloudMyWorkItem
  store: 'local' | 'backend'
  userId: number | readonly number[]
}
type Store = PendingProjectIssue['store']
interface WorkReader {
  subscribeMyWorkChanges?(listener: () => void): () => void
  listMyWork(options: {
    cursor?: string
    includeCompleted: false
    viewerIds?: readonly number[]
  }): Promise<{
    items: CloudMyWorkItem[]
    errors?: string[]
    next_cursor?: string | null
  }>
}
type LiveClient = WorkbenchServices['projectChatClient']
type Assignment = { time: number; key: string }

function assignmentIndex() {
  return new OrderedItemList<Assignment>(
    (a, b) => b.time - a.time || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
}

function assignmentSnapshot(index = assignmentIndex()) {
  const entries = index.snapshot()
  return {
    latest: entries.getAt(0)?.time,
    // The empty key precedes every Issue at the cutoff, excluding all ties.
    countAfter: (time?: number) =>
      time == null ? entries.size : entries.lowerBoundIndex({ time, key: '' }),
  }
}

interface PendingSnapshot {
  assignments: Record<Store, ReturnType<typeof assignmentSnapshot>>
  items: PendingProjectIssue[]
  errors: Record<string, string>
  loading: Record<Store, boolean>
  ready: Record<Store, boolean>
}

/** Each source publishes independently; detaching revokes reads and live callbacks. */
export function createPendingProjectIssuesStore({
  local,
  cloud,
  userId,
  localViewer,
  localClient,
  cloudClient,
}: {
  local?: WorkReader
  cloud?: WorkReader
  userId?: number
  localViewer: number | readonly number[]
  localClient?: LiveClient
  cloudClient?: LiveClient
}) {
  const listeners = new Set<() => void>()
  const sequences = new Map<Store, number>()
  const failedSubscriptions = new Map<Store, () => Promise<void>>()
  let epoch = 0
  let disconnect: (() => void) | undefined
  let snapshot: PendingSnapshot = {
    assignments: { local: assignmentSnapshot(), backend: assignmentSnapshot() },
    items: [],
    errors: {},
    ready: { local: !local, backend: !cloud || userId == null },
    loading: { local: Boolean(local), backend: Boolean(cloud && userId != null) },
  }
  const publish = (next: PendingSnapshot) => {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  const refresh = async (onlyStore?: Store) => {
    if (!listeners.size) return
    const generation = epoch
    await Promise.resolve()
    if (generation !== epoch || !listeners.size) return
    await Promise.all(
      (
        [
          ['local', local, localViewer],
          ['backend', cloud, userId],
        ] as const
      ).map(async ([store, api, viewer]) => {
        if (!api || viewer == null || (onlyStore && onlyStore !== store)) return
        const sequence = (sequences.get(store) ?? 0) + 1
        sequences.set(store, sequence)
        const current = () =>
          generation === epoch && listeners.size > 0 && sequences.get(store) === sequence
        publish({ ...snapshot, loading: { ...snapshot.loading, [store]: true } })
        try {
          const viewerIds = typeof viewer === 'number' ? [viewer] : viewer
          const identity = typeof viewer === 'number' ? viewer : new Set(viewer.map(String))
          const collected = new Map<string, PendingProjectIssue & { assignment?: Assignment }>()
          const assignments = assignmentIndex()
          const seen = new Set<string>()
          const pageSnapshot = () => {
            const items = snapshot.items.filter(row => row.store !== store)
            for (const row of collected.values()) items.push(row)
            return {
              ...snapshot,
              items,
              assignments: { ...snapshot.assignments, [store]: assignmentSnapshot(assignments) },
            }
          }
          let cursor: string | undefined
          do {
            const response = await api.listMyWork({
              cursor,
              includeCompleted: false,
              viewerIds: store === 'local' ? viewerIds : undefined,
            })
            if (!current()) return
            for (const item of response.items) {
              const key = `${item.cloud_project_id}:${item.id}`
              const previous = collected.get(key)?.assignment
              if (previous) assignments.remove(previous)
              let assignment: Assignment | undefined
              if (isOpenHomeAssignment(item, identity)) {
                const time =
                  currentAssignmentTime(item)?.milliseconds ?? (Date.parse(item.created_at) || 0)
                assignment = { time, key }
                assignments.insert(assignment)
              }
              collected.set(key, { item, store, userId: viewer, assignment })
            }
            if (response.errors?.length) throw new Error(response.errors.join('\n'))
            cursor = response.next_cursor || undefined
            if (cursor && seen.has(cursor)) throw new Error('Repeated project-work cursor')
            if (cursor) seen.add(cursor)
            if (cursor && !snapshot.ready[store]) publish(pageSnapshot())
          } while (cursor)
          publish({
            ...pageSnapshot(),
            errors: { ...snapshot.errors, [store]: '' },
            ready: { ...snapshot.ready, [store]: true },
          })
        } catch (error) {
          if (current())
            publish({
              ...snapshot,
              errors: {
                ...snapshot.errors,
                [store]: error instanceof Error ? error.message : String(error),
              },
            })
        } finally {
          if (current()) publish({ ...snapshot, loading: { ...snapshot.loading, [store]: false } })
        }
      })
    )
  }
  const pending = new Map<Store, ReturnType<typeof setTimeout>>()
  function scheduleRefresh(store: Store) {
    if (!listeners.size) return
    clearTimeout(pending.get(store))
    pending.set(
      store,
      setTimeout(() => {
        pending.delete(store)
        void refresh(store)
      }, 200)
    )
  }
  const connect = () => {
    const generation = ++epoch
    void refresh()
    const releases: (() => void)[] = []
    const stopMyWork = local?.subscribeMyWorkChanges?.(() => void refresh('local'))
    if (stopMyWork) releases.push(stopMyWork)
    for (const [store, client] of [
      ['local', localClient],
      ['backend', cloudClient],
    ] as const) {
      const subscribe = client?.subscribeLoopItemChanges?.bind(client)
      if (!subscribe) continue
      const key = `live:${store}`
      const onChange = () => {
        if (generation !== epoch || !listeners.size) return
        scheduleRefresh(store)
      }
      const start = async () => {
        failedSubscriptions.delete(store)
        let release: () => void
        try {
          release = await subscribe(onChange)
        } catch (error) {
          if (generation !== epoch || !listeners.size) return
          failedSubscriptions.set(store, start)
          publish({ ...snapshot, errors: { ...snapshot.errors, [key]: String(error) } })
          return
        }
        if (generation !== epoch || !listeners.size) return release()
        releases.push(release)
        if (snapshot.errors[key])
          publish({ ...snapshot, errors: { ...snapshot.errors, [key]: '' } })
      }
      void start()
    }
    return () => {
      epoch++
      failedSubscriptions.clear()
      for (const release of releases) release()
      for (const timeout of pending.values()) clearTimeout(timeout)
    }
  }
  return {
    getSnapshot: () => snapshot,
    scheduleRefresh,
    refresh(onlyStore?: Store) {
      // A list refresh cannot restore a listener removed by a failed connection.
      for (const [store, start] of [...failedSubscriptions]) {
        if (!onlyStore || store === onlyStore) void start()
      }
      return refresh(onlyStore)
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1 && (local || cloud)) disconnect = connect()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          disconnect?.()
          disconnect = undefined
        }
      }
    },
  }
}
