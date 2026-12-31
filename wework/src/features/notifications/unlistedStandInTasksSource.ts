import { RuntimeTaskSnapshotIndex } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskSnapshotIndex'
import { isPersonalStandInTask } from '@/features/workbench/runtimeTaskNotificationContent'
import { isStandInIdentityTask } from '@/lib/runtime-task-visibility'
import type { StandInExecutorApi } from '@/api/standIn'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'

export interface UnlistedTaskCandidate {
  key: string
  address: RuntimeTaskReminderItem['address']
  signature: string
  directIdentity?: boolean
  live?: boolean
}

export interface PendingIdentityKeys {
  keys(): Iterable<string>
  subscribeMissing(listener: (key: string) => void): () => void
}

export function isStandInNotificationTask(task: RuntimeTaskReminderItem['task']): boolean {
  const origin = task.runtimeHandle?.origin as { initiatedBy?: string } | undefined
  return origin?.initiatedBy === 'stand_in' || isPersonalStandInTask({ task })
}

// Share a small RPC budget across inventory seeding, live updates and retries.
const MAX_CONCURRENT_READS = 8

interface PendingRead {
  candidate: UnlistedTaskCandidate
  attempt: number
}

interface Retry extends PendingRead {
  dueAt: number
  timer: ReturnType<typeof setTimeout>
}

/** One API owner discovers hidden executions and owns their bounded read retries. */
export function createUnlistedStandInTasksSource(
  reader: Pick<StandInExecutorApi, 'readTask'> | undefined
) {
  let loaded = new RuntimeTaskSnapshotIndex<RuntimeTaskReminderItem>()
  // Discovery starts when the subscription attaches, after the first render. Read
  // outstanding keys at publication time so that first commit sees in-flight lookups.
  const lookingUp = new Set<string>()
  const missing = new Set<(key: string) => void>()
  const pendingIdentityKeys: PendingIdentityKeys = {
    keys: () => lookingUp.keys(),
    subscribeMissing(listener) {
      missing.add(listener)
      return () => missing.delete(listener)
    },
  }
  let snapshot = { loaded, pendingIdentityKeys }
  const attempted = new Map<string, UnlistedTaskCandidate>()
  const ordinary = new Set<string>()
  const listeners = new Set<() => void>()
  let inventory = new RuntimeTaskSnapshotIndex<PendingRead>()
  let updates = new RuntimeTaskSnapshotIndex<PendingRead>()
  let inventoryDue = false
  let active = 0
  const retries = new Set<Retry>()
  let suspended: Retry[] = []
  let generation = 0
  const current = (candidate: UnlistedTaskCandidate, owner: number) =>
    listeners.size > 0 && owner === generation && attempted.get(candidate.key) === candidate
  const publish = (next: typeof loaded, key: string) => {
    // A confirmed identity enters via the loaded snapshot. A miss only invalidates
    // that key's provisional route and must not rebuild the full reminder inventory.
    if (lookingUp.delete(key)) {
      const item = next.get(key)
      if (!item || !isStandInIdentityTask(item.task)) missing.forEach(listener => listener(key))
    }
    if (next === loaded) return
    loaded = next
    snapshot = { loaded, pendingIdentityKeys }
    listeners.forEach(listener => listener())
  }
  const schedule = (candidate: UnlistedTaskCandidate, attempt: number, dueAt: number) => {
    const owner = generation
    const retry: Retry = {
      candidate,
      attempt,
      dueAt,
      timer: setTimeout(
        () => {
          retries.delete(retry)
          if (current(candidate, owner)) enqueue(candidate, attempt)
        },
        Math.max(0, dueAt - Date.now())
      ),
    }
    retries.add(retry)
  }
  const read = async (candidate: UnlistedTaskCandidate, attempt: number, owner: number) => {
    if (!reader || !current(candidate, owner)) return
    try {
      // Reminders use status and origin. Opening the task fetches current permissions separately.
      const result = await reader.readTask(candidate.address.deviceId, candidate.address.taskId, {
        includeTaskPermissions: false,
      })
      if (!current(candidate, owner)) return
      if (!result.success || !result.task) {
        publish(loaded.remove(candidate.key), candidate.key)
        return
      }
      const task = result.task
      if (!isStandInNotificationTask(task)) {
        if (task.runtimeHandle?.origin) ordinary.add(candidate.key)
        publish(loaded.remove(candidate.key), candidate.key)
        return
      }
      const item: RuntimeTaskReminderItem = {
        key: candidate.key,
        address: candidate.address,
        task,
        workspace: {
          deviceId: candidate.address.deviceId,
          available: true,
          workspacePath: task.workspacePath,
          tasks: [task],
        },
        projectName: '',
      }
      publish(loaded.set(candidate.key, item), candidate.key)
    } catch (error) {
      if (!current(candidate, owner)) return
      console.warn('[Wework] Failed to read unlisted execution for collaboration notifications', {
        address: candidate.address,
        error,
      })
      if (attempt >= 2) {
        // Transport errors end discovery without deleting a previously verified task.
        attempted.delete(candidate.key)
        publish(loaded, candidate.key)
      } else schedule(candidate, attempt + 1, Date.now() + 500 * (attempt + 1))
    }
  }
  const drain = () => {
    while (listeners.size && active < MAX_CONCURRENT_READS) {
      // Give live changes the next slot, then alternate while both queues have work.
      const takeUpdate = updates.size > 0 && (!inventoryDue || !inventory.size)
      const next = (takeUpdate ? updates : inventory).values().next()
      if (next.done) return
      const { candidate, attempt } = next.value
      if (takeUpdate) updates = updates.remove(candidate.key)
      else inventory = inventory.remove(candidate.key)
      inventoryDue = takeUpdate && inventory.size > 0
      active++
      void read(candidate, attempt, generation).finally(() => {
        active--
        drain()
      })
    }
  }
  const enqueue = (candidate: UnlistedTaskCandidate, attempt: number) => {
    // Promote an inventory lookup on a live change, retaining one queued read per task.
    if (candidate.live || updates.has(candidate.key)) {
      inventory = inventory.remove(candidate.key)
      updates = updates.set(candidate.key, { candidate, attempt })
    } else inventory = inventory.set(candidate.key, { candidate, attempt })
    drain()
  }
  const discover = (candidates: Iterable<UnlistedTaskCandidate>) => {
    if (reader) {
      for (const candidate of candidates) {
        if (
          ordinary.has(candidate.key) ||
          attempted.get(candidate.key)?.signature === candidate.signature
        )
          continue
        attempted.set(candidate.key, candidate)
        if (candidate.directIdentity && !loaded.has(candidate.key)) lookingUp.add(candidate.key)
        enqueue(candidate, 0)
      }
    }
  }
  return {
    getSnapshot: () => snapshot,
    discover,
    remove(key: string) {
      inventory = inventory.remove(key)
      updates = updates.remove(key)
      attempted.delete(key)
      ordinary.delete(key)
      publish(loaded.remove(key), key)
    },
    subscribe(listener: () => void, pending: UnlistedTaskCandidate[]) {
      listeners.add(listener)
      for (const retry of suspended) {
        if (current(retry.candidate, generation))
          schedule(retry.candidate, retry.attempt, retry.dueAt)
      }
      suspended = []
      discover(pending)
      drain()
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        // Cancel native timers synchronously; a same-commit handoff keeps its retry budget.
        suspended = [...retries]
        for (const retry of retries) clearTimeout(retry.timer)
        retries.clear()
        queueMicrotask(() => {
          if (listeners.size) return
          generation++
          inventory = new RuntimeTaskSnapshotIndex<PendingRead>()
          updates = new RuntimeTaskSnapshotIndex<PendingRead>()
          inventoryDue = false
          attempted.clear()
          lookingUp.clear()
          suspended = []
        })
      }
    },
  }
}
