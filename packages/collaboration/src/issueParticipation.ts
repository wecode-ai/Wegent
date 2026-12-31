import type { RequestUserInputQuestion } from '@wegent/chat-core/runtime'
import { executionDisplayStatus, isExecutionTerminal } from './issue-detail/executionStatus'
import type { IssueCoordination, IssuePendingReply } from './types'

/** Shared Issue handoff state; execution progress is deliberately independent. */
export interface IssueHumanRequest {
  can_assign?: boolean
  can_reply?: boolean
  id: string
  project_id: string
  issue_id: string
  issue_title?: string
  root_comment_id: string
  source_message_id?: string
  runtime_device_id: string
  runtime_task_id: string
  item_id: string
  question: string
  questions?: RequestUserInputQuestion[]
  recipient_user_id: number | null
  recipient_name: string | null
  responsible_user_id?: number
  responsible_user_name?: string | null
  blocks_progress: boolean
  status: 'pending' | 'answering' | 'resolved' | 'cancelled'
  version: number
  created_at: string
  updated_at: string
  answer_message_id?: string | null
  delivery_error?: 'rejected' | 'uncertain'
  waiting_since?: string
  events?: {
    type:
      | 'requested'
      | 'assigned'
      | 'answered'
      | 'accepted'
      | 'cancelled'
      | 'delivery_rejected'
      | 'delivery_uncertain'
      | 'blocking_changed'
    at: string
    user_id?: number
    from_user_id?: number | null
    to_user_id?: number | null
    message_id?: string
    blocks_progress?: boolean
  }[]
}

export interface IssueParticipationSource {
  status?: string
  assignee_user_id?: number | null
  assignee_name?: string | null
  assignee_agent_id?: string | null
  assignee_team_id?: number | null
  created_by_user_id?: number
  created_by_user_name?: string | null
  execution_state?: string | null
  ai_state?: { status?: string | null; completed_at?: string | null } | null
  human_requests?: readonly IssueHumanRequest[]
  coordination?: Pick<IssueCoordination, 'pendingReply' | 'pendingMemberReplies'> | null
  processing_actor?: { kind: 'agent' | 'stand_in'; name: string } | null
  created_at?: string | null
  human_waiting_since?: string | null
  assignment_history?: readonly {
    to_type: string | null
    to_id: string | null
    at: string
  }[]
}

export type TerminalIssueStatus = 'completed' | 'cancelled' | 'archived'

export function isTerminalIssueStatus(status: unknown): status is TerminalIssueStatus {
  return status === 'completed' || status === 'cancelled' || status === 'archived'
}

function isPendingRequest(request: IssueHumanRequest): boolean {
  return request.status === 'pending' || request.status === 'answering'
}

export function pendingIssueHumanRequests(
  item: IssueParticipationSource,
  viewer?: IssueParticipationViewer
): IssueHumanRequest[] {
  if (isTerminalIssueStatus(item.status)) return []
  return (
    item.human_requests?.filter(
      request =>
        isPendingRequest(request) &&
        (viewer === undefined || matchesViewer(humanTarget(item, request)?.id, viewer))
    ) ?? []
  )
}

export function hasPendingIssueInput(item: IssueParticipationSource): boolean {
  return Boolean(pendingInputs(item))
}

export function issueParticipation(item: IssueParticipationSource): 'ai' | 'human' | null {
  if (isTerminalIssueStatus(item.status)) return null
  if (hasPendingIssueInput(item)) return 'human'
  return item.processing_actor ||
    executionDisplayStatus(item.execution_state ?? item.ai_state?.status) === 'running'
    ? 'ai'
    : 'human'
}

export function standInProcessingActor(
  handle: Record<string, unknown> | null | undefined,
  running: boolean
) {
  const origin = handle?.origin as Record<string, unknown> | undefined
  return running && origin?.initiatedBy === 'stand_in'
    ? { kind: 'stand_in' as const, name: '' }
    : undefined
}

type Person = IssuePendingReply['recipients'][number]

function humanTarget(item: IssueParticipationSource, request?: IssueHumanRequest): Person | null {
  const ownerId = item.assignee_user_id ?? item.created_by_user_id
  const id = request?.recipient_user_id ?? request?.responsible_user_id ?? ownerId
  if (id == null) return null
  const ownerName =
    (ownerId === item.assignee_user_id ? item.assignee_name : null) ||
    (ownerId === item.created_by_user_id ? item.created_by_user_name : null)
  const supplied =
    request?.recipient_user_id != null ? request.recipient_name : request?.responsible_user_name
  const name =
    supplied ||
    (id === ownerId ? ownerName : id === item.created_by_user_id ? item.created_by_user_name : null)
  return { id, name: name?.trim() || '' }
}

interface PendingInputs {
  replyRecipients: Person[]
  assignees: Person[]
  waitingSince: Map<string, string | null>
}

function earlierWait(current?: string | null, candidate?: string | null) {
  if (!candidate || !Number.isFinite(Date.parse(candidate))) return current ?? null
  return !current || Date.parse(candidate) < Date.parse(current) ? candidate : current
}

// Cards, filters and notifications share the same immutable Issue snapshot.
// Index the recipients only. Each question keeps its own thread and comment ID.
const inputByIssue = new WeakMap<IssueParticipationSource, PendingInputs | null>()

function pendingInputs(item: IssueParticipationSource): PendingInputs | null {
  if (isTerminalIssueStatus(item.status)) return null
  const { pendingReply, pendingMemberReplies } = item.coordination ?? {}
  if (!pendingReply && !pendingMemberReplies?.length && !item.human_requests?.length) return null
  const cached = inputByIssue.get(item)
  if (cached !== undefined) return cached
  const assignees: Person[] = []
  const waitingSince = new Map<string, string | null>()
  function add(person: Person, since?: string) {
    const key = String(person.id)
    const previous = waitingSince.get(key)
    if (previous === undefined) assignees.push(person)
    waitingSince.set(key, earlierWait(previous, since))
  }
  function addReply(reply: IssuePendingReply) {
    for (const recipient of reply.recipients) add(recipient, reply.waitingSince)
  }
  if (pendingReply) addReply(pendingReply)
  pendingMemberReplies?.forEach(addReply)
  const requests = pendingIssueHumanRequests(item)
  const replyRecipients = requests.length ? assignees.slice() : assignees
  for (const request of requests) {
    const person = humanTarget(item, request)
    const since =
      request.waiting_since ?? (request.recipient_user_id == null ? request.created_at : undefined)
    if (person) add(person, since)
  }
  const inputs =
    assignees.length || requests.length ? { replyRecipients, assignees, waitingSince } : null
  inputByIssue.set(item, inputs)
  return inputs
}

export function pendingIssueReplyRecipients(item: IssueParticipationSource) {
  return pendingInputs(item)?.replyRecipients ?? []
}

export function issueHumanAssignees(item: IssueParticipationSource): Person[] {
  const inputs = pendingInputs(item)
  if (inputs) return inputs.assignees
  const owner = humanTarget(item)
  return owner ? [owner] : []
}

export type IssueParticipationViewer = string | number | readonly (string | number)[]

function viewerIds(viewer: IssueParticipationViewer) {
  return typeof viewer === 'object' ? viewer : [viewer]
}

function matchesViewer(id: unknown, viewer: IssueParticipationViewer): boolean {
  return id != null && viewerIds(viewer).some(value => String(value) === String(id))
}

export function issueNeedsUser(
  item: IssueParticipationSource,
  userId: IssueParticipationViewer
): boolean {
  if (issueParticipation(item) !== 'human') return false
  const inputs = pendingInputs(item)
  return inputs
    ? viewerIds(userId).some(id => inputs.waitingSince.has(String(id)))
    : matchesViewer(item.assignee_user_id ?? item.created_by_user_id, userId)
}

function executionCompletedAt(item: IssueParticipationSource) {
  const rawCompletion = item.ai_state?.completed_at
  // Legacy execution timestamps are naive UTC, not the viewer's local time.
  return (
    item.human_waiting_since ??
    (rawCompletion && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(rawCompletion)
      ? `${rawCompletion.replace(' ', 'T')}Z`
      : rawCompletion)
  )
}

/** Explain creator follow-up separately from an explicit human handoff. */
export function issueCreatorFollowUp(item: IssueParticipationSource) {
  if (
    item.assignee_user_id != null ||
    hasPendingIssueInput(item) ||
    issueParticipation(item) !== 'human'
  )
    return null
  const status = executionDisplayStatus(item.execution_state ?? item.ai_state?.status)
  const completed = executionCompletedAt(item)
  if (!status && !completed && item.assignee_agent_id == null && item.assignee_team_id == null)
    return null
  if (status && !isExecutionTerminal(status)) return { kind: 'progress', since: null } as const
  return { kind: 'idle', since: completed ?? null } as const
}

/** Missing historical handoff evidence must not become an invented waiting age. */
export function issueWaitingSince(
  item: IssueParticipationSource,
  userId: IssueParticipationViewer
): string | null {
  if (!issueNeedsUser(item, userId)) return null
  const inputs = pendingInputs(item)
  if (inputs) {
    let earliest: string | null = null
    for (const id of viewerIds(userId)) {
      earliest = earlierWait(earliest, inputs.waitingSince.get(String(id)))
    }
    return earliest
  }
  const currentPersonId = item.assignee_user_id ?? item.created_by_user_id
  const latestAssignment = item.assignment_history?.at(-1)
  const assignment =
    latestAssignment &&
    ((latestAssignment.to_type === 'user' &&
      String(latestAssignment.to_id) === String(currentPersonId)) ||
      (item.assignee_user_id == null &&
        latestAssignment.to_type == null &&
        latestAssignment.to_id == null))
      ? latestAssignment.at
      : undefined
  const completed = executionCompletedAt(item)
  if (item.execution_state && (!isExecutionTerminal(item.execution_state) || !completed))
    return null
  const candidates = [assignment, completed].filter(
    (value): value is string => Boolean(value) && Number.isFinite(Date.parse(value!))
  )
  if (candidates.length) return candidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0]
  return !item.execution_state &&
    !item.ai_state &&
    matchesViewer(item.created_by_user_id, userId) &&
    (item.assignee_user_id == null || item.assignee_user_id === item.created_by_user_id)
    ? (item.created_at ?? null)
    : null
}

/** Ownership alone cannot recreate work after its explicit questions were handled. */
export function issueAwaitsUser(
  item: IssueParticipationSource,
  viewer: IssueParticipationViewer
): boolean {
  if (!issueNeedsUser(item, viewer)) return false
  if (!item.human_requests?.length || hasPendingIssueInput(item)) return true

  return issueAssignedAfter(
    item,
    viewer,
    Math.max(...item.human_requests.map(request => Date.parse(request.updated_at)))
  )
}

/** A later explicit assignment is new work; edits and execution completion are not. */
function issueAssignedAfter(
  item: IssueParticipationSource,
  viewer: IssueParticipationViewer,
  handledAt: number
): boolean {
  const assignment = item.assignment_history?.at(-1)
  if (
    assignment?.to_type !== 'user' ||
    String(assignment.to_id) !== String(item.assignee_user_id ?? item.created_by_user_id)
  )
    return false
  return (
    issueNeedsUser({ ...item, human_requests: [] }, viewer) && Date.parse(assignment.at) > handledAt
  )
}
