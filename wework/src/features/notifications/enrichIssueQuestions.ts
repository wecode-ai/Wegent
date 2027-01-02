import {
  isAsyncRequestUserInputPayload,
  isImplementationPlanRequestUserInput,
} from '@wegent/chat-core/runtime-user-input'
import {
  issueHumanRequestRetryAt,
  type IssueHumanRequestList,
  type IssueHumanRequestsApi,
} from '@/api/issueHumanRequests'
import { isTerminalIssueStatus } from '@wegent/collaboration'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { TaskSource } from './NotificationTaskSourceContext'
import {
  issueHumanInteraction,
  issueQuestionIdentities,
  issueQuestionIdentity,
} from './issueHumanInteractions'
import { isBusinessQuestion, type RuntimeInteraction } from './runtimeInteractions'
import { logInteractionLoadFailure } from './interactionDiagnostics'

function canRetire(item: RuntimeInteraction) {
  return (
    item.source === 'stand_in' &&
    isAsyncRequestUserInputPayload(item.payload) &&
    !isImplementationPlanRequestUserInput(item.payload)
  )
}

/** Only a verified transition after this question can retire it. */
function issueClosure(
  item: RuntimeInteraction,
  issue: IssueHumanRequestList['issue']
): RuntimeInteraction['issueClosure'] {
  if (!issue?.status_changed_at || item.createdAtInferred || !isTerminalIssueStatus(issue.status))
    return
  const at = Date.parse(issue.status_changed_at)
  if (item.createdAt > 0 && item.createdAt < at) return { status: issue.status, at }
}

interface QuestionPoll {
  retryAt: Map<string, number>
  force: boolean
}

const MAX_MISSING_ISSUES = 256

/** Keep negative results within one account and cloud API, never across reply checks. */
export function createIssueQuestionPoller(inbox: () => readonly RuntimeInteraction[]) {
  let cloud: IssueHumanRequestsApi | undefined
  let retryAt = new Map<string, number>()
  return ({ services, userId }: TaskSource, force: boolean) => {
    if (cloud !== services?.issueHumanRequestsApi) {
      cloud = services?.issueHumanRequestsApi
      retryAt = new Map()
    }
    return createIssueQuestionEnricher(services, userId, inbox, { retryAt, force })
  }
}

async function readQuestions(
  api: IssueHumanRequestsApi,
  item: RuntimeInteraction,
  key: string,
  poll?: QuestionPoll
) {
  const project = item.project!
  const retryAt = project.store === 'backend' ? poll?.retryAt : undefined
  if (retryAt && !poll?.force && (retryAt.get(key) ?? 0) > Date.now()) return null
  retryAt?.delete(key)
  try {
    const { items, issue } = await api.list(project.projectId, project.issueId)
    if (issue && (issue.project_id !== project.projectId || issue.issue_id !== project.issueId))
      throw new Error('Issue question scope mismatch')
    const byRequest = new Map<string, IssueHumanRequestList['items'][number]>()
    for (const request of items) {
      const key = JSON.stringify([request.runtime_task_id, request.item_id])
      if (!byRequest.has(key)) byRequest.set(key, request)
    }
    return { issue, byRequest }
  } catch (error) {
    const nextRead = issueHumanRequestRetryAt(project.store, error)
    if (retryAt && nextRead) {
      if (retryAt.size >= MAX_MISSING_ISSUES) retryAt.delete(retryAt.keys().next().value!)
      retryAt.set(key, nextRead)
    }
    logInteractionLoadFailure('issue-access', error, item.task.address)
    return null
  }
}

/** One poll shares the same authority read and request index per Issue. */
export function createIssueQuestionEnricher(
  services: WorkbenchServices | undefined,
  userId: number | undefined,
  inbox: () => readonly RuntimeInteraction[],
  poll?: QuestionPoll
) {
  const reads = new Map<string, ReturnType<typeof readQuestions>>()
  const read = (question: RuntimeInteraction) => {
    const project = question.project!
    const api =
      project.store === 'local'
        ? services?.localIssueHumanRequestsApi
        : services?.issueHumanRequestsApi
    if (!api) return
    const key = JSON.stringify([project.store, project.projectId, project.issueId])
    if (!reads.has(key)) reads.set(key, readQuestions(api, question, key, poll))
    return reads.get(key)
  }
  const enrich = async (question: RuntimeInteraction): Promise<RuntimeInteraction | null> => {
    const project = question.project
    if (!project || question.answered || question.cached) return question
    if (!isBusinessQuestion(question.payload)) return question
    const assistantQuestion = canRetire(question)
    const itemId = question.payload.itemId ?? question.payload.item_id
    if (!assistantQuestion && !itemId) return question
    const lookup = read(question)
    if (!lookup) return question
    const listed = await lookup
    if (!listed) {
      const identity = issueQuestionIdentity(question)
      if (identity && issueQuestionIdentities(inbox()).has(identity)) return null
      return { ...question, replyUnavailable: true, replyLookupFailed: true }
    }
    const shared = listed.byRequest.get(JSON.stringify([question.task.address.taskId, itemId]))
    if (shared) {
      const viewers =
        project.store === 'local'
          ? (services?.localParticipationIdentity?.viewerUserIds ?? [0])
          : [userId]
      const addressed = viewers.some(
        user =>
          user != null &&
          (shared.recipient_user_id === user ||
            (shared.recipient_user_id === null && shared.responsible_user_id === user))
      )
      if (!addressed || !['pending', 'answering'].includes(shared.status)) return null
    }
    const closure =
      assistantQuestion && shared?.status !== 'answering' && issueClosure(question, listed.issue)
    if (closure) return { ...question, answered: true, issueClosure: closure }
    if (!shared) return question
    // Terminal Issues leave the shared inbox even when an addressed question is
    // still pending. Preserve the native reminder without granting a private reply.
    if (assistantQuestion && isTerminalIssueStatus(listed.issue?.status))
      return { ...question, replyUnavailable: true }
    return {
      ...question,
      id: issueHumanInteraction(shared, project.store).id,
      project: { ...project, rootCommentId: shared.root_comment_id },
      sharedRequest: shared,
    }
  }
  return {
    preload: read,
    enrich,
    async enrichAll(questions: RuntimeInteraction[]) {
      const enriched = await Promise.all(questions.map(enrich))
      return enriched.filter((question): question is RuntimeInteraction => question !== null)
    },
  }
}
