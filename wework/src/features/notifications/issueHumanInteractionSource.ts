import { dequal } from 'dequal'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeInteraction } from './runtimeInteractions'
import { issueHumanInteraction } from './issueHumanInteractions'

type Api = WorkbenchServices['issueHumanRequestsApi']
type Store = 'local' | 'backend'
interface Snapshot {
  items: RuntimeInteraction[]
  resolved: RuntimeInteraction[]
  transferred: RuntimeInteraction[]
  error?: string
}
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** Inbox discovery never grants cached questions permission to reply. */
export function createIssueHumanInteractionSource(api: Api, store: Store) {
  let snapshot: Snapshot = {
    items: [],
    resolved: [],
    transferred: [],
  }
  let epoch = 0
  let sequence = 0
  const listeners = new Set<() => void>()
  const publish = (patch: Partial<Snapshot>) => {
    const next = { ...snapshot, ...patch }
    if (
      next.error === snapshot.error &&
      dequal(next.items, snapshot.items) &&
      next.resolved === snapshot.resolved &&
      dequal(next.transferred, snapshot.transferred)
    )
      return
    snapshot = next
    listeners.forEach(listener => listener())
  }
  const refresh = async () => {
    const requestedEpoch = epoch
    await Promise.resolve()
    if (!api || !listeners.size || requestedEpoch !== epoch) return
    const requestedSequence = ++sequence
    const attached = () => listeners.size > 0 && epoch === requestedEpoch
    const current = () => attached() && sequence === requestedSequence
    try {
      const response = await api.inbox()
      if (!current()) return
      const ids = new Set(response.items.map(item => item.id))
      const removed = snapshot.items.filter(
        item => item.sharedRequest && !ids.has(item.sharedRequest.id)
      )
      const incoming = response.items.map(request => issueHumanInteraction(request, store))
      // The inbox owns membership. Detail reads only determine what belongs in history.
      const retained = snapshot.transferred.filter(item => !ids.has(item.sharedRequest!.id))
      const transferred =
        removed.length || retained.length !== snapshot.transferred.length
          ? [...retained, ...removed].slice(-100)
          : snapshot.transferred
      publish({ items: incoming, transferred, error: undefined })
      const projectReads = new Map<string, ReturnType<NonNullable<Api>['list']>>()
      const resolved = []
      const failures = new Set<string>()
      for (const previous of removed) {
        const project = previous.project!
        const key = JSON.stringify([project.projectId, project.issueId])
        try {
          let read = projectReads.get(key)
          if (!read) {
            read = api.list(project.projectId, project.issueId)
            projectReads.set(key, read)
          }
          const result = await read
          if (!attached()) return
          if (!snapshot.transferred.includes(previous)) continue
          const question = result.items.find(item => item.id === previous.sharedRequest!.id)
          if (question && ['resolved', 'cancelled'].includes(question.status))
            resolved.push(previous)
        } catch (cause) {
          if (!attached()) return
          failures.add(message(cause))
        }
      }
      const confirmed = resolved.filter(item => snapshot.transferred.includes(item))
      if (confirmed.length) publish({ resolved: [...snapshot.resolved, ...confirmed].slice(-100) })
      if (current() && failures.size) publish({ error: [...failures].join('\n') })
    } catch (cause) {
      if (!current()) return
      publish({
        items: snapshot.items.map(item => ({ ...item, cached: true })),
        error: message(cause),
      })
    }
  }
  return {
    api,
    getSnapshot: () => snapshot,
    refresh,
    discover(localPending?: boolean) {
      return store === 'backend' || localPending === true || snapshot.items.length > 0
        ? refresh()
        : Promise.resolve()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        epoch += 1
        if (store === 'backend' || snapshot.items.length > 0) void refresh()
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) epoch += 1
      }
    },
  }
}
