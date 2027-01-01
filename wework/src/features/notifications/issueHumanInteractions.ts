import type { IssueHumanRequest } from '@wegent/collaboration'
import type { RuntimeInteraction } from './runtimeInteractions'
import { interactionId } from './runtimeInteractions'

export interface ValidatedIssueResolution {
  questionIdentity: string
  nativeInteractionId: string
}

/** The durable item identity survives native request IDs and device aliases. */
export function issueQuestionIdentity(item: RuntimeInteraction): string | null {
  const request = item.sharedRequest
  const project = item.project
  const questionId = request?.item_id ?? item.payload.itemId ?? item.payload.item_id
  if (!project || !questionId) return null
  return JSON.stringify([
    project.store,
    String(project.projectId),
    project.issueId,
    request?.runtime_task_id ?? item.task.address.taskId,
    questionId,
  ])
}

const inboxIdentities = new WeakMap<readonly RuntimeInteraction[], ReadonlySet<string | null>>()

/** Share the question index between inbox projection and failed Issue lookups. */
export function issueQuestionIdentities(items: readonly RuntimeInteraction[]) {
  const cached = inboxIdentities.get(items)
  if (cached) return cached
  const identities = new Set(items.map(issueQuestionIdentity))
  identities.delete(null)
  inboxIdentities.set(items, identities)
  return identities
}

/** Only an actual reassignment starts a new dismissal scope for the same question. */
export function issueQuestionHandoff(item: RuntimeInteraction): string | undefined {
  const request = item.sharedRequest
  if (!request) return undefined
  if (request.waiting_since && request.waiting_since !== request.created_at)
    return request.waiting_since
  const assignment = request.events?.findLast(
    event => event.type === 'assigned' && event.from_user_id !== event.to_user_id
  )
  return assignment?.at ?? 'initial'
}

/** Only server-validated handled questions supersede a retained native snapshot. */
export function isResolvedIssueQuestion(
  native: RuntimeInteraction,
  validatedResolved: readonly RuntimeInteraction[]
): boolean {
  return validatedResolved.some(resolved => {
    const questionIdentity = issueQuestionIdentity(resolved)
    return (
      questionIdentity &&
      matchesIssueResolution(native, {
        questionIdentity,
        nativeInteractionId: resolved.id,
      })
    )
  })
}

export function matchesIssueResolution(
  native: RuntimeInteraction,
  resolution: ValidatedIssueResolution
): boolean {
  const identity = issueQuestionIdentity(native)
  return identity
    ? identity === resolution.questionIdentity
    : !native.project && native.id === resolution.nativeInteractionId
}

/** Durable settlement also supersedes stale caches and stale project-work snapshots. */
export function hasRecordedIssueResolution(
  item: RuntimeInteraction,
  history: readonly { resolvedIssueQuestion?: ValidatedIssueResolution }[]
): boolean {
  return history.some(
    entry =>
      entry.resolvedIssueQuestion && matchesIssueResolution(item, entry.resolvedIssueQuestion)
  )
}

/** Shared Issue questions never require access to another member's private runtime. */
export function issueHumanInteraction(
  request: IssueHumanRequest,
  store: 'local' | 'backend'
): RuntimeInteraction {
  const address = { deviceId: request.runtime_device_id, taskId: request.runtime_task_id }
  const task = {
    key: JSON.stringify([store, request.project_id, request.issue_id, request.id]),
    address,
    task: {
      taskId: request.runtime_task_id,
      title: request.issue_title || request.issue_id,
      workspacePath: '',
      runtime: 'codex' as const,
    },
    workspace: {
      deviceId: request.runtime_device_id,
      workspacePath: '',
      available: true,
      tasks: [],
    },
    projectName: request.project_id,
  }
  return {
    id: interactionId(task, `item:${request.item_id}`),
    requestKey: `item:${request.item_id}`,
    source: 'project',
    task,
    sharedRequest: request,
    payload: {
      kind: 'request_user_input',
      delivery: 'async',
      itemId: request.item_id,
      questions: request.questions?.length
        ? request.questions
        : [{ id: request.id, question: request.question, is_other: true, options: [] }],
    },
    question: request.question,
    // A handoff enters this recipient's queue at the start of their own wait.
    createdAt: Date.parse(request.waiting_since ?? request.created_at),
    answered: false,
    sourceMessageIds: request.source_message_id ? [request.source_message_id] : undefined,
    project: {
      projectId: request.project_id,
      issueId: request.issue_id,
      rootCommentId: request.root_comment_id,
      store,
    },
  }
}
