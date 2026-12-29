import {
  isAsyncRequestUserInputPayload,
  isImplementationPlanRequestUserInput,
} from '../../../packages/chat-core/src/runtime-user-input'
import {
  hasPendingIssueInput,
  issueAwaitsUser,
  issueWaitingSince,
  isTerminalIssueStatus,
  pendingIssueHumanRequests,
  type IssueHumanRequest,
} from '../../../packages/collaboration/src/issueParticipation'
import type { CollaborationIssue } from '../../../packages/collaboration/src/types'
import { canQuickReply, interactionId, isBusinessQuestion } from './pendingRuntime'
import type { PendingEntry } from './pendingWork'

export type PendingIssue = NonNullable<PendingEntry['issue']>
export type Store = PendingIssue['store']
export interface IssueQuestions {
  items: IssueHumanRequest[]
  issue?: {
    project_id: string
    issue_id: string
    status: string
    status_changed_at: string | null
  }
}

export function projectIssueKey({ store, projectId, issueId }: PendingIssue) {
  return JSON.stringify([store, projectId, issueId])
}

function questionKey(row: PendingEntry) {
  const request = row.sharedRequest
  const payload = row.block?.renderPayload
  const item = request?.item_id ?? payload?.itemId ?? payload?.item_id
  const task = request?.runtime_task_id ?? row.conversation?.address.taskId
  const issue = row.issue
  if (!issue || !item || !task) return
  return JSON.stringify([issue.store, issue.projectId, issue.issueId, task, item])
}

export function projectWorkEntry(
  item: CollaborationIssue,
  store: Store,
  viewers: number[]
): PendingEntry | null {
  if (
    item.can_view_detail === false ||
    !issueAwaitsUser(item, viewers) ||
    pendingIssueHumanRequests(item, viewers).length
  )
    return null
  const waitingSince = issueWaitingSince(item, viewers)
  const issue = { store, projectId: item.cloud_project_id, issueId: item.id }
  return {
    id: `project-issue:${store}:${issue.projectId}:${issue.issueId}:${waitingSince ?? 'untracked'}`,
    source: 'project',
    title: item.project_name || item.title,
    question: item.title,
    timestamp: Date.parse(waitingSince ?? item.updated_at) || 0,
    detail: item.description,
    waitingSince,
    issue,
    projectItem: true,
    hasPendingIssueInput: hasPendingIssueInput(item),
  }
}

function addressed(request: IssueHumanRequest, store: Store, userId: number) {
  const viewer = request.recipient_user_id ?? request.responsible_user_id
  return viewer === userId || (store === 'local' && viewer === 0)
}

export function sharedEntry(
  request: IssueHumanRequest,
  store: Store,
  userId: number
): PendingEntry | null {
  if (!addressed(request, store, userId) || !['pending', 'answering'].includes(request.status))
    return null
  const timestamp = Date.parse(request.created_at)
  const id = interactionId(
    { deviceId: request.runtime_device_id, taskId: request.runtime_task_id },
    'item:' + request.item_id
  )
  const reply =
    request.status === 'pending' &&
    request.can_reply !== false &&
    request.recipient_user_id === userId &&
    request.root_comment_id
  return {
    id,
    source: 'project',
    title: request.issue_title || request.issue_id,
    question: request.question,
    timestamp,
    sharedRequest: request,
    replyTarget: reply ? 'shared' : undefined,
    waitingSince:
      request.waiting_since ?? (request.recipient_user_id == null ? request.created_at : null),
    issue: {
      store,
      projectId: request.project_id,
      issueId: request.issue_id,
      rootCommentId: request.root_comment_id,
    },
    block: {
      id: request.item_id,
      type: 'tool',
      toolName: 'request_user_input',
      status: 'pending',
      subtaskId: request.runtime_task_id,
      createdAt: timestamp,
      renderPayload: {
        kind: 'request_user_input',
        delivery: 'async',
        itemId: request.item_id,
        questions: request.questions?.length
          ? request.questions
          : [{ id: request.id, question: request.question, is_other: true, options: [] }],
      },
    },
  }
}

function canRetire(row: PendingEntry) {
  const payload = row.block?.renderPayload
  return (
    row.source === 'stand_in' &&
    payload &&
    isAsyncRequestUserInputPayload(payload) &&
    isBusinessQuestion(payload) &&
    !isImplementationPlanRequestUserInput(payload)
  )
}

export function requiresIssueRead(row: PendingEntry) {
  return (
    !!row.issue &&
    !row.answeredAt &&
    !row.cached &&
    row.block &&
    (canQuickReply(row.block.renderPayload) || canRetire(row))
  )
}

export function indexQuestions(target: PendingIssue, page: IssueQuestions) {
  const matches = (item: { project_id: string; issue_id: string }) =>
    item.project_id === target.projectId && item.issue_id === target.issueId
  if (page.issue && !matches(page.issue)) throw new Error('问题不属于当前事项')
  const requests = new Map<string, IssueHumanRequest>()
  for (const item of page.items) {
    if (!matches(item)) throw new Error('问题不属于当前事项')
    const key = JSON.stringify([item.runtime_task_id, item.item_id])
    if (!requests.has(key)) requests.set(key, item)
  }
  return (row: PendingEntry) => {
    const payload = row.block?.renderPayload
    return requests.get(
      JSON.stringify([
        row.sharedRequest?.runtime_task_id ?? row.conversation?.address.taskId,
        row.sharedRequest?.item_id ?? payload?.itemId ?? payload?.item_id,
      ])
    )
  }
}

/** Only an authoritative transition strictly after the original question can retire it. */
export function enrichProjectQuestion(
  row: PendingEntry,
  userId: number,
  request: IssueHumanRequest | undefined,
  issue: IssueQuestions['issue']
): PendingEntry | null {
  if (!row.issue) return row
  if (
    request &&
    (!addressed(request, row.issue.store, userId) ||
      !['pending', 'answering'].includes(request.status))
  )
    return null
  const retired = canRetire(row) && isTerminalIssueStatus(issue?.status)
  if (
    retired &&
    request?.status !== 'answering' &&
    issue?.status_changed_at &&
    row.timestamp > 0 &&
    !row.createdAtInferred
  ) {
    const at = Date.parse(issue.status_changed_at)
    if (row.timestamp < at)
      return { ...row, replyTarget: undefined, answeredAt: at, closure: issue.status }
  }
  if (!request) return row
  if (retired || !row.block || !canQuickReply(row.block.renderPayload))
    return { ...row, replyTarget: undefined }
  // Only inbox membership can make a shared request actionable.
  return { ...row, sharedRequest: request, replyTarget: undefined }
}

export function mergePendingProjects(
  runtime: PendingEntry[],
  projects: PendingEntry[],
  userId: number,
  runningIssues?: ReadonlySet<string>
): PendingEntry[] {
  const shared = new Map<string, PendingEntry>()
  const questions = new Set<string>()
  const entries = new Map<string, PendingEntry>()
  for (const item of projects) {
    if (item.projectItem || !item.issue) continue
    const key = questionKey(item)
    if (key) shared.set(key, item)
    entries.set(item.id, item)
    if (!item.answeredAt) questions.add(projectIssueKey(item.issue))
  }
  for (const row of runtime) {
    const key = questionKey(row)
    const sharedRow = key && shared.get(key)
    if (sharedRow) {
      entries.set(sharedRow.id, {
        ...sharedRow,
        source: row.source,
        conversation: row.conversation,
      })
      continue
    }
    if (row.sharedRequest || entries.has(row.id)) continue
    if (row.issue && !row.answeredAt) questions.add(projectIssueKey(row.issue))
    const mismatch = row.replyTarget === 'owner' && row.standInOwner?.userId !== userId
    entries.set(row.id, mismatch ? { ...row, replyTarget: undefined } : row)
  }
  for (const row of projects) {
    if (!row.projectItem || !row.issue) continue
    const key = projectIssueKey(row.issue)
    if (questions.has(key) || (runningIssues?.has(key) && !row.hasPendingIssueInput)) continue
    entries.set(row.id, row)
  }
  return [...entries.values()]
}
