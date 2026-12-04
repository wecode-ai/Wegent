import { useMemo, useState, useSyncExternalStore } from 'react'
import type { StandInExecutorApi } from '@/api/standIn'
import type { RuntimeTaskAddress } from '@/types/api'
import { useWorkbenchTaskReminders } from '@/features/workbench/runtimeTaskReminders'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { StandInDelegatedWork } from './StandInDelegatedWork'
import { groupStandInDelegations, selectStandInDelegatedWork } from './standInDelegatedBranches'

export function StandInIssueDelegatedWork({
  api,
  userId,
  address,
  aliases,
  active,
  onOpenTask,
}: {
  api: StandInExecutorApi
  userId: number
  address: RuntimeTaskAddress
  aliases: ReadonlyMap<string, string>
  active: boolean
  onOpenTask?(address: RuntimeTaskAddress): void | Promise<void>
}) {
  const { deviceId, taskId } = address
  const { items } = useWorkbenchTaskReminders()
  const resource = useMemo(
    () =>
      createAsyncResource(
        JSON.stringify([userId, deviceId, taskId]),
        () => api.remoteRoleBranches(userId, deviceId, taskId),
        {
          refreshIntervalMs: 3000,
          refreshIntervalMode: 'after-settle',
          refreshOnSubscribe: true,
        }
      ),
    [api, userId, deviceId, taskId]
  )
  const snapshot = useSyncExternalStore(
    active ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const groups = groupStandInDelegations(
    selectStandInDelegatedWork(items, snapshot.data?.items ?? [], userId, deviceId, taskId, aliases)
  )
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  if (!groups.length) return null
  return (
    <div className="space-y-2" data-testid="stand-in-issue-delegated-work">
      {groups.map(group => (
        <StandInDelegatedWork
          key={group.root}
          branches={group.branches}
          expanded={expanded.has(group.root)}
          onExpandedChange={open =>
            setExpanded(previous => {
              const next = new Set(previous)
              if (open) next.add(group.root)
              else next.delete(group.root)
              return next
            })
          }
          taskId={taskId}
          onOpenTask={onOpenTask}
          onCancel={async (root, branch) => {
            await api.cancelRoleWork(
              userId,
              branch?.dispatcherDeviceId ?? deviceId,
              taskId,
              root,
              branch?.taskId
            )
            await resource.reload()
          }}
          onRetry={async branch => {
            await api.retryRoleWork(
              userId,
              branch.dispatcherDeviceId,
              taskId,
              branch.root,
              branch.taskId,
              branch.attempt
            )
            await resource.reload()
          }}
        />
      ))}
    </div>
  )
}
