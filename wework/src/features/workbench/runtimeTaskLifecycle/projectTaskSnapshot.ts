import type { ExecutorRuntimeClient } from '@/api/executorAccess'
import type { WorkbenchServices } from '../workbenchServices'
import type { RuntimeTaskLifecycleStore } from './RuntimeTaskLifecycleStore'
import type { RuntimeTaskAddress } from '@/types/api'

type ReadOptions = Parameters<NonNullable<ExecutorRuntimeClient['getRuntimeTask']>>[1]

export function taskSnapshotReader(
  address: RuntimeTaskAddress,
  store: RuntimeTaskLifecycleStore,
  readTask: ExecutorRuntimeClient['getRuntimeTask'],
  readProjectTask: WorkbenchServices['readProjectRuntimeTaskSnapshot']
) {
  const projectSession = address.projectSession
  if (!projectSession) {
    return readTask
      ? (options?: ReadOptions) => (options ? readTask(address, options) : readTask(address))
      : undefined
  }
  if (!readProjectTask) return undefined

  return async (options?: ReadOptions) => {
    const target = { ...address, projectSession }
    const snapshot = options
      ? await readProjectTask(target, options)
      : await readProjectTask(target)
    const task = store.getTask(address)?.task
    if (!snapshot || !task) return null

    const { lastTurnId, ...execution } = snapshot
    return {
      ...task,
      ...execution,
      taskId: task.taskId,
      ...(lastTurnId !== undefined ? { runtimeHandle: { ...task.runtimeHandle, lastTurnId } } : {}),
      optimistic: false,
    }
  }
}
