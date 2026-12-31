import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { OrderedItemList } from '@wegent/collaboration/platform'
import { countAfter } from './sidebarReadTime'
import { EMPTY_ISSUE_KEYS, issueKey, type ProjectIssueKeys } from './projectIssueMembership'
import {
  hasPendingIssueInput,
  issueAwaitsUser,
  issueCreatorFollowUp,
  issueWaitingSince,
  pendingIssueHumanRequests,
} from '@wegent/collaboration'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import { ISSUE_ASSIGNMENTS_CHANGED } from '@/features/todo/issueAssignmentEvents'
import type { RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import type { TaskSource } from './NotificationTaskSourceContext'
import {
  createPendingProjectIssuesStore,
  type PendingProjectIssue,
} from './pendingProjectIssuesStore'

export type PendingProjectIssueWithAge = PendingProjectIssue & {
  followUp?: ReturnType<typeof issueCreatorFollowUp>
  waitingSince: string | null
  timestamp: number
}

export const projectItemId = ({ item, store }: PendingProjectIssue) =>
  `project-issue:${store}:${item.cloud_project_id}:${item.id}`

export const projectDismissalId = (row: PendingProjectIssueWithAge) =>
  `${projectItemId(row)}:${row.waitingSince ?? 'untracked'}`

function createIssueFilter(candidates: PendingProjectIssueWithAge[]) {
  let previousQuestions: ProjectIssueKeys | undefined
  let previousRunning: ProjectIssueKeys | undefined
  const positions = new Map<string, number>()
  const positionsByRank = new OrderedItemList<number>((a, b) => a - b)
  let visible = positionsByRank.snapshot()
  candidates.forEach((row, index) => {
    positions.set(issueKey(row.store, row.item.cloud_project_id, row.item.id), index)
  })
  return (questions: ProjectIssueKeys, running: ProjectIssueKeys) => {
    // A sibling can still be running while a member waits for this viewer.
    const isHidden = (key: string, index: number) =>
      questions.has(key) || (running.has(key) && !hasPendingIssueInput(candidates[index].item))
    let changed = false
    const update = (key: string) => {
      const index = positions.get(key)
      if (index === undefined) return
      const hidden = isHidden(key, index)
      if (hidden) {
        if (positionsByRank.remove(index)) changed = true
      } else if (positionsByRank.indexOf(index) < 0) {
        positionsByRank.insert(index)
        changed = true
      }
    }
    if (!previousQuestions || !previousRunning) {
      // A new work page supplies whole rows. Seed from those rows only.
      for (const key of positions.keys()) update(key)
    } else if (positions.size) {
      if (questions !== previousQuestions) previousQuestions.diffAgainst(questions, update, update)
      if (running !== previousRunning) previousRunning.diffAgainst(running, update, update)
    }
    previousQuestions = questions
    previousRunning = running
    if (changed) visible = positionsByRank.snapshot()
    return visible
  }
}

/** The page and tab share this projection of current Issues and conversation requests. */
export function usePendingProjectIssues(
  interactions: Pick<RuntimeInteractionsValue, 'isDismissed' | 'history'>,
  questionIssues: ProjectIssueKeys,
  source: TaskSource | null,
  readAssignmentTime: (store: PendingProjectIssue['store']) => number | undefined
) {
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
        readAssignmentTime,
      }),
    [local, cloud, userId, localViewer, localClient, cloudClient, readAssignmentTime]
  )
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const supported = Boolean(local || (cloud && userId != null))
  useWindowEvent('focus', () => void store.refresh(), { enabled: supported })
  useDOMEvent('window', ISSUE_ASSIGNMENTS_CHANGED, () => void store.refresh('backend'), {
    enabled: Boolean(cloud && userId != null),
  })
  const runningIssues = source?.runningProjectIssues ?? EMPTY_ISSUE_KEYS
  const { isDismissed, history } = interactions
  const rankedIssues = useMemo(() => {
    const rows: PendingProjectIssueWithAge[] = []
    if (!snapshot.items.length) return rows
    for (const row of snapshot.items) {
      if (
        !issueAwaitsUser(row.item, row.userId) ||
        pendingIssueHumanRequests(row.item, row.userId).length
      )
        continue
      const waitingSince = issueWaitingSince(row.item, row.userId)
      rows.push({
        ...row,
        followUp: issueCreatorFollowUp(row.item),
        waitingSince,
        timestamp: Date.parse(waitingSince ?? row.item.updated_at) || 0,
      })
    }
    // BTree positions follow this snapshot's stable time order across visibility updates.
    return rows.sort((a, b) => b.timestamp - a.timestamp)
  }, [snapshot.items])
  const candidates = useMemo(() => {
    if (!rankedIssues.length) return rankedIssues
    const dismissed = new Set(history.filter(entry => entry.dismissed).map(entry => entry.id))
    return rankedIssues.filter(row => {
      const id = projectDismissalId(row)
      return !dismissed.has(id) && !isDismissed?.(id)
    })
  }, [rankedIssues, isDismissed, history])
  const filterIssues = useMemo(() => createIssueFilter(candidates), [candidates])
  const visible = useMemo(
    () => filterIssues(questionIssues, runningIssues),
    [filterIssues, questionIssues, runningIssues]
  )
  const items = useMemo(() => {
    let rows: PendingProjectIssueWithAge[] | undefined
    return () => (rows ??= Array.from(visible, index => candidates[index]))
  }, [visible, candidates])
  const firstIndex = visible.getAt(0)
  const first = firstIndex == null ? undefined : candidates[firstIndex]
  const complete =
    snapshot.ready.local &&
    snapshot.ready.backend &&
    !snapshot.errors.local &&
    !snapshot.errors.backend
  const { assigned, latestAssignment, errors } = snapshot
  const assignmentCount = useCallback(
    (readAt: typeof latestAssignment = {}) => {
      const count = (store: 'local' | 'backend') =>
        errors[store] || (latestAssignment[store] ?? -1) <= (readAt[store] ?? -1)
          ? 0
          : assigned[store]
      return { count: count('local') + count('backend'), complete }
    },
    [assigned, latestAssignment, errors, complete]
  )
  const loading = snapshot.loading.local || snapshot.loading.backend
  const ready =
    (Boolean(local) && snapshot.ready.local) ||
    (Boolean(cloud && userId != null) && snapshot.ready.backend)
  return useMemo(
    () => ({
      count: visible.size,
      first,
      unreadCount: (readAt?: number) =>
        readAt == null
          ? visible.size
          : visible.lowerBoundIndex(countAfter(candidates, readAt, row => row.timestamp)),
      assignmentCount,
      latestAssignment,
      get items() {
        return items()
      },
      errors: snapshot.errors,
      loading,
      ready,
      supported,
      refresh: store.refresh,
    }),
    [
      visible,
      items,
      first,
      candidates,
      assignmentCount,
      latestAssignment,
      snapshot.errors,
      loading,
      ready,
      supported,
      store,
    ]
  )
}
