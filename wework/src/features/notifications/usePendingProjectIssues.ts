import { useMemo, useSyncExternalStore } from 'react'
import {
  issueAwaitsUser,
  issueWaitingSince,
  pendingIssueHumanRequests,
} from '@wegent/collaboration'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import { ISSUE_ASSIGNMENTS_CHANGED } from '@/features/todo/issueAssignmentEvents'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import type { RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import { useNotificationTaskSource } from './NotificationTaskSourceContext'
import {
  createPendingProjectIssuesStore,
  type PendingProjectIssue,
} from './pendingProjectIssuesStore'

export type { PendingProjectIssue } from './pendingProjectIssuesStore'

function issueKey(store: string, projectId: string | number, itemId: string) {
  return JSON.stringify([store, String(projectId), itemId])
}

export const projectItemId = ({ item, store }: PendingProjectIssue) =>
  `project-issue:${store}:${item.cloud_project_id}:${item.id}`

export const projectDismissalId = (row: PendingProjectIssue) =>
  `${projectItemId(row)}:${issueWaitingSince(row.item, row.userId) ?? 'untracked'}`

/** The page and tab share this projection of current Issues and conversation requests. */
export function usePendingProjectIssues(
  interactions: Pick<RuntimeInteractionsValue, 'pending' | 'isDismissed' | 'history'>
) {
  const source = useNotificationTaskSource()
  const local = source?.services?.projectSpaceApis?.local
  const cloud = source?.services?.projectSpaceApis?.cloud
  const userId = source?.userId
  const localViewer = source?.services?.localParticipationIdentity?.viewerUserIds ?? 0
  const localClient = source?.services?.localProjectChatClient
  const cloudClient = source?.services?.projectChatClient
  const store = useMemo(
    () =>
      createPendingProjectIssuesStore({
        local,
        cloud,
        userId,
        localViewer,
        localClient,
        cloudClient,
      }),
    [local, cloud, userId, localViewer, localClient, cloudClient]
  )
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const supported = Boolean(local || (cloud && userId != null))
  useWindowEvent('focus', () => void store.refresh(), { enabled: supported })
  useDOMEvent('window', ISSUE_ASSIGNMENTS_CHANGED, () => void store.refresh('backend'), {
    enabled: Boolean(cloud && userId != null),
  })
  const tasks = source?.items
  const items = useMemo(() => {
    if (!snapshot.items.length) return snapshot.items
    const { pending, isDismissed } = interactions
    const questionIssues = new Set(
      pending.flatMap(({ project }) =>
        project ? [issueKey(project.store, project.projectId, project.issueId)] : []
      )
    )
    const runningIssues = new Set<string>()
    for (const { task } of tasks ?? []) {
      const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
      if (!origin || typeof origin.loopItemId !== 'string' || !isRuntimeTaskExecutionRunning(task))
        continue
      runningIssues.add(
        issueKey(
          origin.projectStore === 'local' ? 'local' : 'backend',
          String(origin.cloudProjectId),
          origin.loopItemId
        )
      )
    }
    return snapshot.items.filter(row => {
      const { item, store, userId } = row
      const key = issueKey(store, item.cloud_project_id, item.id)
      return (
        !questionIssues.has(key) &&
        !pendingIssueHumanRequests(item).length &&
        issueAwaitsUser(
          runningIssues.has(key) ? { ...item, execution_state: 'running' } : item,
          userId
        ) &&
        !isDismissed?.(projectDismissalId(row))
      )
    })
  }, [snapshot.items, tasks, interactions])
  const loading = snapshot.loading.local || snapshot.loading.backend
  const ready =
    (Boolean(local) && snapshot.ready.local) ||
    (Boolean(cloud && userId != null) && snapshot.ready.backend)
  return useMemo(
    () => ({ items, errors: snapshot.errors, loading, ready, supported, refresh: store.refresh }),
    [items, snapshot.errors, loading, ready, supported, store]
  )
}
