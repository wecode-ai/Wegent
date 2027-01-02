import type { RuntimeTaskSummary } from '@/types/runtime'

// On a consenting desktop, tasks.get is scoped to stand-in conversations.
// The transcript identity read checks live access and excludes archived tasks
// without fetching history or scanning the device's conversation list.
export async function notificationTask(
  taskId: string,
  appDevice: boolean,
  read: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  lookup: () => Promise<RuntimeTaskSummary | undefined>
): Promise<RuntimeTaskSummary | undefined> {
  if (!appDevice) return lookup()
  const result = await read('runtime.tasks.transcript', { taskId, identityOnly: true })
  if (!result || typeof result !== 'object') throw new Error('原会话已不可用')
  const item = result as Record<string, unknown>
  const { workspacePath, runtime, running } = item
  if (
    item.taskId !== taskId ||
    item.success === false ||
    item.status === 'archived' ||
    typeof workspacePath !== 'string' ||
    !workspacePath.trim() ||
    typeof runtime !== 'string' ||
    !runtime.trim() ||
    typeof running !== 'boolean'
  )
    throw new Error('原会话已不可用')
  return { taskId, runtime, workspacePath, running, title: '' }
}
