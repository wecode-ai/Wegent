import { DSH_BACKGROUND_CONCURRENCY } from '@/api/dsh/backgroundRequests'
import type {
  ArchivedConversationItem,
  RuntimeTaskAddress,
  RuntimeTaskArchiveResponse,
} from '@/types/api'
import type { WorkbenchState } from '@/types/workbench'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import {
  findRuntimeTask,
  findRuntimeTaskWorkspace,
  findRuntimeTaskProjectWork,
} from './workbenchRuntimeHelpers'

export function archivedReceiptItems(
  archiveResults: RuntimeTaskArchiveAttempt[],
  runtimeWork: WorkbenchState['runtimeWork'],
  lifecycleStore: RuntimeTaskLifecycleStore
): ArchivedConversationItem[] {
  return archiveResults.flatMap(({ address, response }) => {
    if (!response?.accepted || response.cleaned) return []
    const task = findRuntimeTask(runtimeWork, address) ?? lifecycleStore.getTask(address)?.task
    const workspace = findRuntimeTaskWorkspace(runtimeWork, address)
    const workspacePath =
      response.workspacePath ||
      task?.workspacePath ||
      address.workspacePath ||
      workspace?.workspacePath
    if (!workspacePath) return []
    const source = response.source ?? 'local'
    const cloudProject =
      source === 'cloud' ? findRuntimeTaskProjectWork(runtimeWork, address)?.project : undefined
    const deviceId = address.deviceId
    const taskId = response.taskId || address.taskId
    const options = task?.modelSelection?.options
    const modelProvider =
      options?.weworkCloudModelNamespace ?? options?.codexProviderId ?? options?.runnerModelProvider
    return [
      {
        id: source === 'local' ? taskId : `${deviceId}:${taskId}`,
        taskId,
        deviceId,
        deviceName: workspace?.deviceName,
        source,
        workspacePath,
        workspaceKind: task?.workspaceKind ?? address.workspaceKind,
        title: task?.title || taskId,
        projectId: cloudProject?.id,
        projectName: cloudProject?.name ?? response.projectName,
        projectKey: cloudProject?.key ?? response.projectKey,
        threadId: task?.threadId ?? address.threadId,
        runtime: task?.runtime ?? address.runtime,
        modelName: task?.modelSelection?.modelName,
        modelProvider: typeof modelProvider === 'string' ? modelProvider : undefined,
        createdAt: task?.createdAt,
        updatedAt: Date.now(),
      },
    ]
  })
}

export type RuntimeTaskArchiveAttempt =
  | {
      address: RuntimeTaskAddress
      response: RuntimeTaskArchiveResponse
      error?: never
    }
  | {
      address: RuntimeTaskAddress
      response?: never
      error: unknown
    }

// Share the admission limit across sidebar clicks and batch calls in this renderer.
// Waiting here keeps the DSH transport's background deadline from starting early.
const pendingArchives = new Set<() => Promise<void>>()
let activeArchives = 0

function startNextArchive() {
  if (activeArchives >= DSH_BACKGROUND_CONCURRENCY) return
  const next = pendingArchives.values().next().value
  if (!next) return

  pendingArchives.delete(next)
  activeArchives += 1
  void next().finally(() => {
    activeArchives -= 1
    startNextArchive()
  })
}

export function archiveRuntimeTaskAddresses(
  addresses: readonly RuntimeTaskAddress[],
  archiveConversation: (address: RuntimeTaskAddress) => Promise<RuntimeTaskArchiveResponse>
): Promise<RuntimeTaskArchiveAttempt[]> {
  return Promise.all(
    addresses.map(
      address =>
        new Promise<RuntimeTaskArchiveAttempt>(resolve => {
          pendingArchives.add(async () => {
            try {
              resolve({ address, response: await archiveConversation(address) })
            } catch (error) {
              resolve({ address, error })
            }
          })
          startNextArchive()
        })
    )
  )
}

export function findFailedRuntimeTaskArchive(
  results: readonly RuntimeTaskArchiveAttempt[]
): RuntimeTaskArchiveAttempt | undefined {
  return results.find(result => !result.response?.accepted)
}
