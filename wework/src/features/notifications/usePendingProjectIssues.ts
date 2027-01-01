import { projectPriority } from './pendingPriority'
import { useMemo, useSyncExternalStore } from 'react'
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

function createIssueFilter(
  candidates: PendingProjectIssueWithAge[],
  isDismissed: RuntimeInteractionsValue['isDismissed']
) {
  const byDismissal = new Map<string, string>()
  let previousDismissals = new Set<string>()
  let previousQuestions: ProjectIssueKeys | undefined
  let previousRunning: ProjectIssueKeys | undefined
  const positions = new Map<string, number>()
  const positionsByRank = new OrderedItemList<number>((a, b) => a - b)
  const ranks = new Uint8Array(candidates.length)
  const byPriority = new OrderedItemList<number>((a, b) => ranks[a] - ranks[b] || a - b)
  let visible = { byTime: positionsByRank.snapshot(), byPriority: byPriority.snapshot() }
  candidates.forEach((row, index) => {
    ranks[index] = projectPriority(row)
    const key = issueKey(row.store, row.item.cloud_project_id, row.item.id)
    positions.set(key, index)
    byDismissal.set(projectDismissalId(row), key)
  })
  const filter = (
    questions: ProjectIssueKeys,
    running: ProjectIssueKeys,
    dismissed: Set<string>
  ) => {
    // A sibling can still be running while a member waits for this viewer.
    const isHidden = (key: string, index: number) =>
      questions.has(key) || (running.has(key) && !hasPendingIssueInput(candidates[index].item))
    let changed = false
    const update = (key: string) => {
      const index = positions.get(key)
      if (index === undefined) return
      const id = projectDismissalId(candidates[index])
      const hidden = isHidden(key, index) || dismissed.has(id) || isDismissed?.(id)
      if (hidden) {
        if (positionsByRank.remove(index)) {
          byPriority.remove(index)
          changed = true
        }
      } else if (positionsByRank.indexOf(index) < 0) {
        positionsByRank.insert(index)
        byPriority.insert(index)
        changed = true
      }
    }
    if (!previousQuestions || !previousRunning) {
      // A new work page supplies whole rows. Seed from those rows only.
      for (const key of positions.keys()) update(key)
    } else if (positions.size) {
      // History is bounded. Recheck changed keys against durable dismissals on eviction.
      if (dismissed !== previousDismissals) {
        const recheck = (id: string) => {
          const key = byDismissal.get(id)
          if (key) update(key)
        }
        for (const id of dismissed) if (!previousDismissals.has(id)) recheck(id)
        for (const id of previousDismissals) if (!dismissed.has(id)) recheck(id)
      }
      if (questions !== previousQuestions) previousQuestions.diffAgainst(questions, update, update)
      if (running !== previousRunning) previousRunning.diffAgainst(running, update, update)
    }
    previousDismissals = dismissed
    previousQuestions = questions
    previousRunning = running
    if (changed) visible = { byTime: positionsByRank.snapshot(), byPriority: byPriority.snapshot() }
    return visible
  }
  return { filter, positions }
}

/** The page and tab share this projection of current Issues and conversation requests. */
export function usePendingProjectIssues(
  interactions: Pick<RuntimeInteractionsValue, 'isDismissed' | 'history'>,
  questionIssues: ProjectIssueKeys,
  source: TaskSource | null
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
      }),
    [local, cloud, userId, localViewer, localClient, cloudClient]
  )
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const supported = Boolean(local || (cloud && userId != null))
  useWindowEvent('focus', () => void store.refresh(), { enabled: supported })
  useDOMEvent('window', ISSUE_ASSIGNMENTS_CHANGED, () => void store.refresh('backend'), {
    enabled: Boolean(cloud && userId != null),
  })
  const runningIssues = source?.runningProjectIssues ?? EMPTY_ISSUE_KEYS
  const { isDismissed, history } = interactions
  const candidates = useMemo(() => {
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
  const dismissed = useMemo(
    () => new Set(history.filter(entry => entry.dismissed).map(entry => entry.id)),
    [history]
  )
  const filterIssues = useMemo(
    () => createIssueFilter(candidates, isDismissed),
    [candidates, isDismissed]
  )
  const { byTime: visible, byPriority } = useMemo(
    () => filterIssues.filter(questionIssues, runningIssues, dismissed),
    [filterIssues, questionIssues, runningIssues, dismissed]
  )
  const items = useMemo(() => {
    let rows: PendingProjectIssueWithAge[] | undefined
    return () => (rows ??= Array.from(byPriority, index => candidates[index]))
  }, [byPriority, candidates])
  const firstIndex = byPriority.getAt(0)
  const newestIndex = visible.getAt(0)
  const newest = newestIndex == null ? undefined : candidates[newestIndex].timestamp
  const first = firstIndex == null ? undefined : candidates[firstIndex]
  const complete =
    snapshot.ready.local &&
    snapshot.ready.backend &&
    !snapshot.errors.local &&
    !snapshot.errors.backend
  const { assignments, errors } = snapshot
  const loading = snapshot.loading.local || snapshot.loading.backend
  const ready =
    (Boolean(local) && snapshot.ready.local) ||
    (Boolean(cloud && userId != null) && snapshot.ready.backend)
  return useMemo(
    () => ({
      findProject: (key: string) => {
        const index = filterIssues.positions.get(key)
        return index != null && visible.indexOf(index) >= 0 ? candidates[index] : undefined
      },
      count: visible.size,
      newest,
      first,
      unreadCount: (readAt?: number) =>
        readAt == null
          ? visible.size
          : visible.lowerBoundIndex(countAfter(candidates, readAt, row => row.timestamp)),
      assignmentCount: (readAt: Partial<Record<PendingProjectIssue['store'], number>> = {}) => ({
        count:
          (errors.local ? 0 : assignments.local.countAfter(readAt.local)) +
          (errors.backend ? 0 : assignments.backend.countAfter(readAt.backend)),
        complete,
      }),
      latestAssignment: { local: assignments.local.latest, backend: assignments.backend.latest },
      get items() {
        return items()
      },
      errors,
      loading,
      ready,
      supported,
      refresh: store.refresh,
      scheduleRefresh: store.scheduleRefresh,
    }),
    [
      visible,
      filterIssues,
      items,
      newest,
      first,
      candidates,
      assignments,
      complete,
      errors,
      loading,
      ready,
      supported,
      store,
    ]
  )
}
