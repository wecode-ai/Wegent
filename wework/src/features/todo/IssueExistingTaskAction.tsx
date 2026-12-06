import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { WeworkWorkspaceRuntimePort } from '@wegent/collaboration'
import type { CloudLoopItem, LoopItemTaskBinding } from '@/api/deliveries'
import { getRuntimeTaskActivityTime } from '@/components/layout/runtimeTaskSidebarHelpers'
import type { RuntimeProjectSpaceRef, RuntimeWorkListResponse } from '@/types/api'
import { toWorkspaceRuntimeTaskAddress } from '@/features/workbench/projectTaskTracking'
import { isStandInMemoryReviewTask } from '@/lib/runtime-task-visibility'
import { publishProjectSpaceTaskBindingChanged } from './projectSpaceSelection'
import { IssueExistingTaskPicker, type ExistingIssueTask } from './IssueExistingTaskPicker'

export interface ExistingIssueTaskSource {
  work?: RuntimeWorkListResponse | null
  loadCloudWork?: (options: { signal: AbortSignal }) => Promise<RuntimeWorkListResponse>
  port: Pick<WeworkWorkspaceRuntimePort, 'bindTask' | 'unbindTask'>
  onLinked?: () => void
}

function collectExistingIssueTasks(
  work: readonly ExistingIssueTaskSource['work'][],
  bindings: readonly Pick<LoopItemTaskBinding, 'device_id' | 'task_id'>[] | undefined,
  linked: ReadonlySet<string>
): ExistingIssueTask[] {
  const existing = new Set(bindings?.map(binding => `${binding.device_id}:${binding.task_id}`))
  const tasks = new Map<string, ExistingIssueTask & { activityTime: number }>()
  const workspaces = work.flatMap(snapshot => [
    ...(snapshot?.projects ?? []).flatMap(entry => entry.deviceWorkspaces),
    ...(snapshot?.chats ?? []),
  ])
  for (const workspace of workspaces) {
    for (const task of workspace.tasks) {
      if (isStandInMemoryReviewTask(task)) continue
      const key = `${workspace.deviceId}:${task.taskId}`
      if (existing.has(key) || linked.has(key)) continue
      tasks.set(key, {
        activityTime: getRuntimeTaskActivityTime(task),
        title: task.title,
        address: {
          deviceId: workspace.deviceId,
          taskId: task.taskId,
          runtime: task.runtime,
          threadId: task.threadId,
          workspacePath: task.workspacePath || workspace.workspacePath,
          runtimeHandle: task.runtimeHandle,
        },
      })
    }
  }
  return [...tasks.values()].sort((left, right) => right.activityTime - left.activityTime)
}

/** All desktop Issue surfaces share task discovery, binding and refresh semantics. */
export function IssueExistingTaskAction({
  source,
  issue,
  project,
  bindings,
  deviceNamesById,
  onLinked,
}: {
  source: ExistingIssueTaskSource
  issue: Pick<CloudLoopItem, 'id'>
  project?: RuntimeProjectSpaceRef
  bindings?: readonly Pick<LoopItemTaskBinding, 'device_id' | 'task_id'>[]
  deviceNamesById?: Readonly<Record<string, string>>
  onLinked: () => void
}) {
  const [linked, setLinked] = useState<Set<string>>(new Set())
  const { work, loadCloudWork } = source
  const [pickerOpen, setPickerOpen] = useState(false)
  const cloudWork = useMemo(
    () =>
      loadCloudWork
        ? createAsyncResource(issue.id, signal => loadCloudWork({ signal }), {
            refreshOnSubscribe: true,
          })
        : null,
    [issue.id, loadCloudWork]
  )
  const cloudSnapshot = useSyncExternalStore(
    (pickerOpen && cloudWork?.subscribe) || subscribeIdleResource,
    cloudWork?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const tasks = useMemo(
    () => collectExistingIssueTasks([work, cloudSnapshot.data], bindings, linked),
    [work, cloudSnapshot.data, bindings, linked]
  )
  return (
    <IssueExistingTaskPicker
      tasks={tasks}
      open={pickerOpen}
      onOpenChange={setPickerOpen}
      loadingTasks={cloudSnapshot.status === 'loading'}
      taskLoadError={cloudSnapshot.status === 'error'}
      deviceNamesById={deviceNamesById}
      onSelect={async task => {
        await source.port.bindTask(
          issue.id,
          toWorkspaceRuntimeTaskAddress(task.address),
          task.title,
          null
        )
        setLinked(
          current => new Set([...current, `${task.address.deviceId}:${task.address.taskId}`])
        )
        if (project)
          publishProjectSpaceTaskBindingChanged({
            task: task.address,
            project,
            type: 'bound',
            itemId: issue.id,
          })
        onLinked()
        source.onLinked?.()
      }}
    />
  )
}
