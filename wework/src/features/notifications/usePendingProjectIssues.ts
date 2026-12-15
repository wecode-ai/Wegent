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
import { EMPTY_ISSUES, issueKey, runningIssuesFor, type IssueCounts } from './projectIssueIndex'
import type { RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import { useNotificationTaskSource } from './NotificationTaskSourceContext'
import {
  createPendingProjectIssuesStore,
  type PendingProjectIssue,
} from './pendingProjectIssuesStore'

export type PendingProjectIssueWithAge = PendingProjectIssue & {
  waitingSince: string | null
}

export const projectItemId = ({ item, store }: PendingProjectIssue) =>
  `project-issue:${store}:${item.cloud_project_id}:${item.id}`

export const projectDismissalId = (row: PendingProjectIssueWithAge) =>
  `${projectItemId(row)}:${row.waitingSince ?? 'untracked'}`

type IssueRows = BTree<number, PendingProjectIssueWithAge>
type IssuePosition = { index: number; row: PendingProjectIssueWithAge }

// Keep source order across removals and restorations. Published trees are immutable.
function createIssueFilter(positions: ReadonlyMap<string, IssuePosition>, visible: IssueRows) {
  let lastQuestions = EMPTY_ISSUES
  let lastListed = EMPTY_ISSUES
  let lastExtra = EMPTY_ISSUES
  return (
    questions: IssueCounts,
    listed: IssueCounts,
    extra: IssueCounts
  ): Pick<IssueRows, 'size' | 'values'> => {
    let next: IssueRows | undefined
    function update(key: string) {
      const position = positions.get(key)
      if (!position) return
      const show = !questions.has(key) && !listed.has(key) && !extra.has(key)
      if (show === (next ?? visible).has(position.index)) return
      next ??= visible.clone()
      if (show) next.set(position.index, position.row)
      else next.delete(position.index)
    }
    // Only zero-to-one and one-to-zero transitions affect visibility.
    if (lastQuestions !== questions) lastQuestions.diffAgainst(questions, update, update)
    if (lastListed !== listed) lastListed.diffAgainst(listed, update, update)
    if (lastExtra !== extra) lastExtra.diffAgainst(extra, update, update)
    lastQuestions = questions
    lastListed = listed
    lastExtra = extra
    if (next) visible = next
    return visible
  }
}

/** The page and tab share this projection of current Issues and conversation requests. */
export function usePendingProjectIssues(
  interactions: Pick<RuntimeInteractionsValue, 'isDismissed' | 'history'>,
  questionIssues: IssueCounts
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
  const { listed = EMPTY_ISSUES, extra = EMPTY_ISSUES } = source
    ? runningIssuesFor(source.items)
    : {}
  const { isDismissed, history } = interactions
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
  const items = useMemo(
    () => filterIssues(questionIssues, listed, extra),
    [filterIssues, questionIssues, listed, extra]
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
