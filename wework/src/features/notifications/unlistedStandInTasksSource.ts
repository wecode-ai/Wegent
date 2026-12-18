import { RuntimeTaskSnapshotIndex } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskSnapshotIndex'
import { isPersonalStandInTask } from '@/features/workbench/runtimeTaskNotificationContent'
import type { StandInExecutorApi } from '@/api/standIn'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'

export interface UnlistedTaskCandidate {
  key: string
  address: RuntimeTaskReminderItem['address']
  signature: string
}

export function isStandInNotificationTask(task: RuntimeTaskReminderItem['task']): boolean {
  const origin = task.runtimeHandle?.origin as { initiatedBy?: string } | undefined
  return origin?.initiatedBy === 'stand_in' || isPersonalStandInTask({ task })
}

interface Retry {
  candidate: UnlistedTaskCandidate
  attempt: number
  dueAt: number
  timer: ReturnType<typeof setTimeout>
}

/** One API owner discovers hidden executions and owns their bounded read retries. */
export function createUnlistedStandInTasksSource(
  reader: Pick<StandInExecutorApi, 'readTask'> | undefined
) {
  let loaded = new RuntimeTaskSnapshotIndex<RuntimeTaskReminderItem>()
  const attempted = new Map<string, string>()
  const ordinary = new Set<string>()
  const listeners = new Set<() => void>()
  const retries = new Set<Retry>()
  let suspended: Retry[] = []
  let generation = 0
  const current = (candidate: UnlistedTaskCandidate, owner: number) =>
    listeners.size > 0 &&
    owner === generation &&
    attempted.get(candidate.key) === candidate.signature
  const publish = (next: typeof loaded) => {
    loaded = next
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
          if (current(candidate, owner)) void read(candidate, attempt, owner)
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
        publish(loaded.remove(candidate.key))
        return
      }
      const task = result.task
      if (!isStandInNotificationTask(task)) {
        if (task.runtimeHandle?.origin) ordinary.add(candidate.key)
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
      publish(loaded.set(candidate.key, item))
    } catch (error) {
      if (!current(candidate, owner)) return
      console.warn('[Wework] Failed to read unlisted execution for collaboration notifications', {
        address: candidate.address,
        error,
      })
      if (attempt >= 2) attempted.delete(candidate.key)
      else schedule(candidate, attempt + 1, Date.now() + 500 * (attempt + 1))
    }
  }
  const discover = (candidates: Iterable<UnlistedTaskCandidate>) => {
    if (reader) {
      for (const candidate of candidates) {
        if (ordinary.has(candidate.key) || attempted.get(candidate.key) === candidate.signature)
          continue
        attempted.set(candidate.key, candidate.signature)
        void read(candidate, 0, generation)
      }
    }
  }
  return {
    getSnapshot: () => loaded,
    discover,
    subscribe(listener: () => void, pending: UnlistedTaskCandidate[]) {
      listeners.add(listener)
      for (const retry of suspended) {
        if (current(retry.candidate, generation))
          schedule(retry.candidate, retry.attempt, retry.dueAt)
      }
      suspended = []
      discover(pending)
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
          attempted.clear()
          suspended = []
        })
      }
    },
  }
}
