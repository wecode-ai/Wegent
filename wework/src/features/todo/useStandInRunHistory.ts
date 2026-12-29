import { useMemo, useState, useSyncExternalStore } from 'react'
import { dequal } from 'dequal'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import type { RuntimeTaskReminderItem } from '../workbench/runtimeTaskLifecycle/types'
import { reportSource } from './standInReportModel'

type Target = { key: string; taskId: string; previous: number }
type Scope = {
  items: RuntimeTaskReminderItem[]
  userId: number
  roleId: string
  standInApi?: {
    reportRuns(
      userId: number,
      deviceId: string,
      roleId: string,
      reportTaskIds: string[],
      signal?: AbortSignal
    ): Promise<{ report: Record<string, unknown> }>
  }
  offline: boolean
}

function historyRequests(items: Scope['items'], start: number) {
  const devices = new Map<string, Map<string, Target>>()
  for (const item of items) {
    const previous = item.task.runtimeHandle?.standInPreviousAt
    if (
      typeof previous !== 'number' ||
      previous < start ||
      item.workspace.available === false ||
      !reportSource(item)
    )
      continue
    const { deviceId, taskId } = item.address
    let tasks = devices.get(deviceId)
    if (!tasks) {
      tasks = new Map()
      devices.set(deviceId, tasks)
    }
    tasks.set(taskId, { key: item.key, taskId, previous })
  }
  return devices
}

type CachedRuns = { previous: number; runs: unknown[] }

function createHistoryLoader(standInApi: Scope['standInApi'], userId: number, roleId: string) {
  let cached = new Map<string, CachedRuns>()
  return async (targets: ReturnType<typeof historyRequests>, signal: AbortSignal) => {
    const history = new Map<string, unknown>()
    if (!standInApi) return history
    const next = new Map<string, CachedRuns>()
    for (const [device, group] of targets) {
      const tasks: Target[] = []
      for (const target of group.values()) {
        const hit = cached.get(target.key)
        if (hit?.previous === target.previous) {
          next.set(target.key, hit)
          history.set(target.key, hit.runs)
        } else tasks.push(target)
      }
      for (let i = 0; i < tasks.length; i += 64) {
        if (signal.aborted) return history
        const batch = tasks.slice(i, i + 64)
        const { report } = await standInApi.reportRuns(
          userId,
          device,
          roleId,
          batch.map(t => t.taskId),
          signal
        )
        for (const { key, taskId, previous } of batch) {
          const runs = report?.[taskId]
          if (Array.isArray(runs) && runs.at(-2)?.[1] === previous) {
            const earlier = runs.slice(0, -1)
            history.set(key, earlier)
            next.set(key, { previous, runs: earlier })
          }
        }
      }
    }
    if (!signal.aborted) cached = next
    return history
  }
}

export function useStandInRunHistory(
  { items, userId, roleId, standInApi, offline }: Scope,
  start: number
) {
  const requests = useMemo(() => historyRequests(items, start), [items, start])
  // Inbox refreshes replace task objects. Reload only when the history versions change.
  const [targets, setTargets] = useState(requests)
  const unchanged = useMemo(() => dequal(requests, targets), [requests, targets])
  if (!unchanged) setTargets(requests)
  const load = useMemo(
    () => createHistoryLoader(standInApi, userId, roleId),
    [standInApi, userId, roleId]
  )
  const resource = useMemo(
    () => createAsyncResource('stand-in-history', signal => load(targets, signal)),
    [load, targets]
  )
  const enabled = !!standInApi && !offline
  const query = useSyncExternalStore(
    enabled ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    resource.getSnapshot
  )
  return {
    data: query.data,
    loading: enabled && targets.size > 0 && (!query.settled || query.status === 'loading'),
    failed: enabled && query.status === 'error',
    error: query.error,
    retry: () => {
      if (resource.hasSubscribers() && resource.getSnapshot().status !== 'loading')
        return resource.reload()
    },
  }
}
