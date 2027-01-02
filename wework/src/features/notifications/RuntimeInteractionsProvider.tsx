import { projectComesFirst } from './pendingPriority'
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useTranslation } from '@/hooks/useTranslation'
import { TransientNotice } from '@/components/common/TransientNotice'
import { useNotificationTaskSource } from './NotificationTaskSourceContext'
import {
  PendingCommandApprovalContext,
  PendingInteractionCountContext,
  PendingQueueContext,
  ProjectAssignmentCountContext,
  QuestionReceiptContext,
  RuntimeInteractionsContext,
} from './RuntimeInteractionsContext'
import { NOTIFICATION_PREFERENCES_CHANGED_EVENT } from './notificationPreferences'
import { QuestionDiscussionProvider } from './QuestionDiscussionProvider'
import { useInteractionDrafts } from './useInteractionDrafts'
import { readPendingInteractionCache } from './interactionStorage'
import { countAfter, useSidebarReadTime } from './sidebarReadTime'
import { usePendingProjectIssues } from './usePendingProjectIssues'
import { createRuntimeInteractionsSource } from './runtimeInteractionsSource'

export function RuntimeInteractionsProvider({
  accountKey,
  children,
}: {
  accountKey: string
  children: ReactNode
}) {
  const source = useNotificationTaskSource()
  const tabs = useWorkspaceTabs()
  const { t } = useTranslation('common')
  const { drafts, answerChoices, replyDrafts, setDraft, discardDraft, retainDraft, retainedReply } =
    useInteractionDrafts(accountKey)
  // The runtime clears the entire draft on completion. Text editing preserves the selected option.
  const updateReply = useCallback(
    (id: string, text: string) => {
      if (!text) answerChoices.select(id)
      setDraft(id, text)
    },
    [answerChoices, setDraft]
  )
  const cached = useMemo(
    () => readPendingInteractionCache(`wework.interactions:${accountKey}:pending`),
    [accountKey]
  )
  const [owner, setOwner] = useState(() => ({
    accountKey,
    store: createRuntimeInteractionsSource(accountKey, cached, {
      source,
      tabs,
      t,
      setDraft: updateReply,
      retainDraft,
      retainedReply,
    }),
  }))
  if (owner.accountKey !== accountKey)
    setOwner({
      accountKey,
      store: createRuntimeInteractionsSource(accountKey, cached, {
        source,
        tabs,
        t,
        setDraft: updateReply,
        retainDraft,
        retainedReply,
      }),
    })
  const store = owner.store
  const observation = store.observe({
    source,
    tabs,
    t,
    setDraft: updateReply,
    retainDraft,
    retainedReply,
  })
  const snapshot = useSyncExternalStore(
    observation.subscribe,
    observation.getSnapshot,
    observation.getSnapshot
  )
  const boardRead = useSidebarReadTime(accountKey, 'board')
  const pendingRead = useSidebarReadTime(accountKey, 'pending')
  const projectIssues = usePendingProjectIssues(
    snapshot.value,
    snapshot.questionIssues,
    tabs.focusedWindow ? null : source
  )
  const { count: assigned, complete } = projectIssues.assignmentCount(boardRead.readAt)
  const { local, backend } = projectIssues.latestAssignment
  const assignments = useMemo(
    () => ({
      count: assigned,
      complete,
      independentReadAt: boardRead.readAt.independent,
      markAllRead: (independent?: number) => boardRead.markAllRead({ local, backend, independent }),
    }),
    [assigned, complete, boardRead, local, backend]
  )
  const refreshInteractions = snapshot.value.refresh
  const refreshProjectIssues = projectIssues.refresh
  const refresh = useCallback(async () => {
    await Promise.all([refreshInteractions(), refreshProjectIssues()])
  }, [refreshInteractions, refreshProjectIssues])
  const value = useMemo(
    () => ({
      ...snapshot.value,
      drafts,
      answerChoices,
      replyDrafts,
      setDraft,
      discardDraft,
      projectIssues,
      refresh,
      projectItemsSupported: projectIssues.supported,
      pendingProjectCount: projectIssues.ready ? projectIssues.count : null,
    }),
    [
      snapshot.value,
      drafts,
      answerChoices,
      replyDrafts,
      setDraft,
      discardDraft,
      projectIssues,
      refresh,
    ]
  )
  const count = value.pending.length + projectIssues.count
  const { pendingById } = snapshot
  const firstQuestion = snapshot.topRequest
  const firstIssue = projectIssues.first
  const project =
    firstIssue && (!firstQuestion || projectComesFirst(firstIssue, firstQuestion))
      ? firstIssue
      : undefined
  const request = project ? undefined : firstQuestion
  const questionCount = value.pending.length
  const { pendingProjectCount: projectCount, projectItemsSupported: projectsSupported } = value
  const unreadCount =
    countAfter(value.pending, pendingRead.readAt.questions, item => item.createdAt) +
    projectIssues.unreadCount(pendingRead.readAt.issues)
  const questions = value.pending[0]?.createdAt
  const issues = projectIssues.newest
  const queue = useMemo(
    () => ({
      unread: {
        count: unreadCount,
        markAllRead: () => pendingRead.markAllRead({ questions, issues }),
      },
      count,
      questionCount,
      projectCount,
      projectsSupported,
      request,
      project,
      findProject: projectIssues.findProject,
      pendingById,
    }),
    [
      count,
      questionCount,
      projectCount,
      projectsSupported,
      request,
      project,
      projectIssues.findProject,
      pendingById,
      unreadCount,
      questions,
      issues,
      pendingRead,
    ]
  )
  useDOMEvent<StorageEvent>('window', 'storage', store.handleStorage)
  useDOMEvent('window', NOTIFICATION_PREFERENCES_CHANGED_EVENT, store.refreshPreferences)
  return (
    <RuntimeInteractionsContext.Provider value={value}>
      <PendingInteractionCountContext.Provider value={value.pending.length}>
        <PendingCommandApprovalContext.Provider value={snapshot.value.pendingCommandApproval}>
          <QuestionDiscussionProvider accountKey={accountKey}>
            <ProjectAssignmentCountContext.Provider value={assignments}>
              <PendingQueueContext.Provider value={queue}>
                <QuestionReceiptContext.Provider value={store.observeQuestionReceipts}>
                  {children}
                </QuestionReceiptContext.Provider>
              </PendingQueueContext.Provider>
            </ProjectAssignmentCountContext.Provider>
          </QuestionDiscussionProvider>
        </PendingCommandApprovalContext.Provider>
      </PendingInteractionCountContext.Provider>
      <TransientNotice
        message={snapshot.replyNotice}
        tone="success"
        onClear={store.clearReplyNotice}
      />
    </RuntimeInteractionsContext.Provider>
  )
}
