import { useMemo, useSyncExternalStore } from 'react'
import { EmptyBTree } from 'sorted-btree'
import type BTree from 'sorted-btree'
import { bulkLoad } from 'sorted-btree/extended/bulkLoad.js'
import {
  issueAwaitsUser,
  issueWaitingSince,
  pendingIssueHumanRequests,
} from '@wegent/collaboration'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import { ISSUE_ASSIGNMENTS_CHANGED } from '@/features/todo/issueAssignmentEvents'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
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

// Each source delivers a full snapshot. Compare membership while reading it so
// unrelated task revisions do not invalidate the issue index.
function createIssueKeySelector<T>(keyFor: (item: T) => string | undefined) {
  let previous: ReadonlySet<string> = new Set()
  return (entries: readonly T[] | undefined) => {
    const next = new Set<string>()
    let added = false
    for (const entry of entries ?? []) {
      const key = keyFor(entry)
      if (key === undefined) continue
      next.add(key)
      if (!previous.has(key)) added = true
    }
    if (added || previous.size !== next.size) previous = next
    return previous
  }
}

function useIssueKeys<T>(items: readonly T[] | undefined, keyFor: (item: T) => string | undefined) {
  const select = useMemo(() => createIssueKeySelector(keyFor), [keyFor])
  return useMemo(() => select(items), [items, select])
}

function questionKey({ project }: RuntimeInteractionsValue['pending'][number]) {
  return project && issueKey(project.store, project.projectId, project.issueId)
}

function runningKey({ task }: RuntimeTaskReminderItem) {
  const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (!origin || typeof origin.loopItemId !== 'string' || !isRuntimeTaskExecutionRunning(task))
    return undefined
  return issueKey(
    origin.projectStore === 'local' ? 'local' : 'backend',
    String(origin.cloudProjectId),
    origin.loopItemId
  )
}

type IssueRows = BTree<number, PendingProjectIssueWithAge>
type IssuePosition = { index: number; row: PendingProjectIssueWithAge }

// Keep source order across removals and restorations. Published trees are immutable.
function createIssueFilter(positions: ReadonlyMap<string, IssuePosition>, visible: IssueRows) {
  let lastQuestions: ReadonlySet<string> = new Set()
  let lastRunning: ReadonlySet<string> = new Set()
  return (
    questions: ReadonlySet<string>,
    running: ReadonlySet<string>
  ): Pick<IssueRows, 'size' | 'values'> => {
    let next: IssueRows | undefined
    function update(key: string) {
      const position = positions.get(key)
      if (!position) return
      const show = !questions.has(key) && !running.has(key)
      if (show === (next ?? visible).has(position.index)) return
      next ??= visible.clone()
      if (show) next.set(position.index, position.row)
      else next.delete(position.index)
    }
    function reconcile(before: ReadonlySet<string>, after: ReadonlySet<string>) {
      if (before === after) return
      for (const key of before) if (!after.has(key)) update(key)
      for (const key of after) if (!before.has(key)) update(key)
    }
    reconcile(lastQuestions, questions)
    reconcile(lastRunning, running)
    lastQuestions = questions
    lastRunning = running
    if (next) visible = next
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
  const filterIssues = useMemo(() => {
    const dismissed = new Set(history.filter(entry => entry.dismissed).map(entry => entry.id))
    const rows: PendingProjectIssueWithAge[] = []
    const order: number[] = []
    const positions = new Map<string, IssuePosition>()
    for (const row of snapshot.items) {
      if (pendingIssueHumanRequests(row.item).length || !issueAwaitsUser(row.item, row.userId))
        continue
      const candidate = { ...row, waitingSince: issueWaitingSince(row.item, row.userId) }
      const id = projectDismissalId(candidate)
      if (dismissed.has(id) || isDismissed?.(id)) continue
      const index = rows.length
      const key = issueKey(row.store, row.item.cloud_project_id, row.item.id)
      positions.set(key, { index, row: candidate })
      order.push(index)
      rows.push(candidate)
    }
    return createIssueFilter(
      positions,
      bulkLoad(order, rows, EmptyBTree.maxNodeSize, (a, b) => a - b)
    )
  }, [snapshot.items, isDismissed, history])
  const questionIssues = useIssueKeys(pending, questionKey)
  const runningIssues = useIssueKeys(tasks, runningKey)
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
