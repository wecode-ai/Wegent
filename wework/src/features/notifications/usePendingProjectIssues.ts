import { useMemo, useSyncExternalStore } from 'react'
import { dequal } from 'dequal'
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

export type PendingProjectIssueWithAge = PendingProjectIssue & {
  waitingSince: string | null
}

function issueKey(store: string, projectId: string | number, itemId: string) {
  return JSON.stringify([store, String(projectId), itemId])
}

export const projectItemId = ({ item, store }: PendingProjectIssue) =>
  `project-issue:${store}:${item.cloud_project_id}:${item.id}`

export const projectDismissalId = (row: PendingProjectIssueWithAge) =>
  `${projectItemId(row)}:${row.waitingSince ?? 'untracked'}`

function createIssueFilter(candidates: PendingProjectIssueWithAge[]) {
  const keys = candidates.map(({ item, store }) => issueKey(store, item.cloud_project_id, item.id))
  const index = new Set(keys)
  let hidden = new Set<string>()
  let visible = candidates
  return (questions: ReadonlySet<string>, running: ReadonlySet<string>) => {
    if (!index.size || (!questions.size && !running.size)) return candidates
    // Lifecycle updates also arrive for tasks that do not change the queue.
    // Only refilter when a candidate actually enters or leaves the hidden set.
    const next = new Set<string>()
    for (const source of [questions, running]) {
      for (const key of source) if (index.has(key)) next.add(key)
    }
    if (dequal(hidden, next)) return visible
    hidden = next
    visible = hidden.size ? candidates.filter((_, i) => !hidden.has(keys[i])) : candidates
    return visible
  }
}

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
  const { pending, isDismissed, history } = interactions
  const candidates = useMemo(() => {
    const dismissed = new Set(history.filter(entry => entry.dismissed).map(entry => entry.id))
    const rows: PendingProjectIssueWithAge[] = []
    for (const row of snapshot.items) {
      if (pendingIssueHumanRequests(row.item).length || !issueAwaitsUser(row.item, row.userId))
        continue
      const candidate = { ...row, waitingSince: issueWaitingSince(row.item, row.userId) }
      const id = projectDismissalId(candidate)
      if (!dismissed.has(id) && !isDismissed?.(id)) rows.push(candidate)
    }
    return rows
  }, [snapshot.items, isDismissed, history])
  const questionIssues = useMemo(
    () =>
      new Set(
        pending.flatMap(({ project }) =>
          project ? [issueKey(project.store, project.projectId, project.issueId)] : []
        )
      ),
    [pending]
  )
  const runningIssues = useMemo(() => {
    const keys = new Set<string>()
    for (const { task } of tasks ?? []) {
      const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
      if (!origin || typeof origin.loopItemId !== 'string' || !isRuntimeTaskExecutionRunning(task))
        continue
      keys.add(
        issueKey(
          origin.projectStore === 'local' ? 'local' : 'backend',
          String(origin.cloudProjectId),
          origin.loopItemId
        )
      )
    }
    return keys
  }, [tasks])
  const filterIssues = useMemo(() => createIssueFilter(candidates), [candidates])
  const items = useMemo(
    () => filterIssues(questionIssues, runningIssues),
    [filterIssues, questionIssues, runningIssues]
  )
  const loading = snapshot.loading.local || snapshot.loading.backend
  const ready =
    (Boolean(local) && snapshot.ready.local) ||
    (Boolean(cloud && userId != null) && snapshot.ready.backend)
  return useMemo(
    () => ({ items, errors: snapshot.errors, loading, ready, supported, refresh: store.refresh }),
    [items, snapshot.errors, loading, ready, supported, store]
  )
}
