import type { TFunction } from 'i18next'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import type { useInteractionDrafts } from './useInteractionDrafts'
import { dequal } from 'dequal'
import type { ProjectIssueKeys } from './projectIssueMembership'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import { isStandInMemoryReviewTask } from '@/lib/runtime-task-visibility'
import type { TaskSource } from './NotificationTaskSourceContext'
import type { createRuntimeInteractionInboxState } from './runtimeInteractionInboxState'
import type { InteractionHistory, RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import type { RuntimeInteraction } from './runtimeInteractions'
import {
  isResolvedIssueQuestion,
  issueQuestionIdentities,
  issueQuestionIdentity,
  issueQuestionHandoff,
  hasRecordedIssueResolution,
} from './issueHumanInteractions'

interface PendingProjection {
  source: TaskSource | null
  inventory: RuntimeTaskReminderItem[]
  loaded: Record<string, RuntimeInteraction[]>
  errors: Record<string, string>
  submitted: ReadonlySet<string>
  history: InteractionHistory[]
  issueInteractions: ReturnType<
    ReturnType<typeof createRuntimeInteractionInboxState>['getSnapshot']
  >
  acceptancePrefix: string
  isDismissed: NonNullable<RuntimeInteractionsValue['isDismissed']>
  onPending(item: RuntimeInteraction): void
}

/** Project the authoritative inbox and native requests without broadening their reply authority. */
export function selectPendingRuntimeInteractions({
  source,
  inventory,
  loaded,
  errors,
  submitted,
  history,
  issueInteractions,
  acceptancePrefix,
  isDismissed,
  onPending,
}: PendingProjection): RuntimeInteraction[] {
  if (!issueInteractions.items.length && !Object.keys(loaded).length) return []
  const visible = new Map(
    [...(source?.items ?? []), ...inventory]
      .filter(item => !isStandInMemoryReviewTask(item.task))
      .map(item => [item.key, item])
  )
  const shared = new Set(issueInteractions.items.map(item => item.id))
  const runtime = Object.values(loaded)
    .flat()
    .filter(
      item =>
        !item.answered &&
        (!item.sharedRequest || shared.has(item.id)) &&
        !isDismissed(item.id, issueQuestionIdentity(item), issueQuestionHandoff(item)) &&
        !isResolvedIssueQuestion(item, issueInteractions.resolved) &&
        !isResolvedIssueQuestion(item, issueInteractions.transferred) &&
        !hasRecordedIssueResolution(item, history) &&
        !submitted.has(item.id) &&
        localStorage.getItem(acceptancePrefix + item.id) === null &&
        visible.has(item.task.key) &&
        (!item.payload.expiresAtUnixMs || item.payload.expiresAtUnixMs > Date.now())
    )
    .map(item => {
      const task = visible.get(item.task.key)!
      return {
        ...item,
        task:
          errors[`inventory:${task.address.deviceId}`] || errors['inventory:']
            ? { ...task, workspace: { ...task.workspace, available: false } }
            : task,
      }
    })
    .sort((a, b) => b.createdAt - a.createdAt)
  const sharedQuestions = issueQuestionIdentities(issueInteractions.items)
  const runtimeQuestions = new Map(
    runtime.flatMap(item => {
      const identity = issueQuestionIdentity(item)
      return identity ? [[identity, item] as const] : []
    })
  )
  const sharedItems = issueInteractions.items.map(item => {
    const identity = issueQuestionIdentity(item)
    const native = identity && runtimeQuestions.get(identity)
    return native ? { ...item, source: native.source, task: native.task } : item
  })
  const pending = []
  for (const item of runtime) {
    if (shared.has(item.id) || sharedQuestions.has(issueQuestionIdentity(item))) continue
    pending.push(item)
    onPending(item)
  }
  for (const item of sharedItems) {
    if (
      isDismissed(item.id, issueQuestionIdentity(item), issueQuestionHandoff(item)) ||
      (item.cached &&
        (isResolvedIssueQuestion(item, issueInteractions.resolved) ||
          hasRecordedIssueResolution(item, history)))
    )
      continue
    pending.push(item)
    onPending(item)
  }
  return pending.sort((a, b) => b.createdAt - a.createdAt)
}

export type InteractionSnapshot = Omit<
  RuntimeInteractionsValue,
  'drafts' | 'replyDrafts' | 'setDraft' | 'discardDraft'
>
export interface InteractionSourceOptions {
  source: TaskSource | null
  tabs: WorkspaceTabsContextValue
  t: TFunction
  setDraft: RuntimeInteractionsValue['setDraft']
  retainDraft: ReturnType<typeof useInteractionDrafts>['retainDraft']
  retainedReply: ReturnType<typeof useInteractionDrafts>['retainedReply']
}

// Keep reply authority and workspace metadata without retaining sibling tasks across refreshes.
export function requestData(item: RuntimeInteraction): RuntimeInteraction {
  const { task } = item
  if (!task.workspace.tasks.length) return item
  return { ...item, task: { ...task, workspace: { ...task.workspace, tasks: [] } } }
}

export const sameRequests = (
  previous: RuntimeInteraction[] | undefined,
  next: RuntimeInteraction[]
) =>
  previous?.length === next.length &&
  next.every((item, index) => dequal(requestData(item), requestData(previous[index])))

export interface RuntimeInteractionSourceSnapshot {
  topRequest?: RuntimeInteraction
  pendingById: ReadonlyMap<string, RuntimeInteraction>
  questionIssues: ProjectIssueKeys
  value: InteractionSnapshot
  replyNotice: string | null
  nativeItems: RuntimeInteraction[]
}
export interface RuntimeInteractionObservation {
  getSnapshot(): RuntimeInteractionSourceSnapshot
  subscribe(listener: () => void): () => void
}
