import type { IssueHumanRequest } from '../../../packages/collaboration/src/issueParticipation'
import type { PersonalIssueTransport } from '../../../packages/collaboration/src/platform/personalIssuesApi'
import type { PendingIssue } from '@/domain/pendingProjects'
import type { LocalRuntime } from './localRuntime'
import { throwIfAborted } from './mobileAbort'

export type PendingTransport = PersonalIssueTransport & {
  put?<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T>
}

export type PendingPerson = { id: number; name: string }

export function localRequestCapabilities(
  item: IssueHumanRequest,
  userId: number
): IssueHumanRequest {
  return {
    ...item,
    can_assign: item.can_assign ?? true,
    can_reply: item.status === 'pending' && item.recipient_user_id === userId,
  }
}

export function canAssignPending(target: PendingIssue, request: IssueHumanRequest) {
  return (
    request.status === 'pending' &&
    request.can_assign !== false &&
    !!request.id &&
    Number.isSafeInteger(request.version) &&
    request.version > 0 &&
    target.projectId === request.project_id &&
    target.issueId === request.issue_id &&
    (!target.rootCommentId || target.rootCommentId === request.root_comment_id)
  )
}

export function createPendingAssignment(
  client: PendingTransport | null,
  phone: Pick<LocalRuntime, 'request'> | null,
  userId: number
) {
  return async (
    target: PendingIssue,
    request: IssueHumanRequest,
    person: PendingPerson,
    signal: AbortSignal
  ): Promise<IssueHumanRequest> => {
    throwIfAborted(signal)
    if (!canAssignPending(target, request)) throw new Error('当前问题不可指派，请刷新后重试')
    const local = target.store === 'local'
    if (!Number.isSafeInteger(person.id) || (local ? person.id !== userId : person.id <= 0))
      throw new Error('请选择有效的处理人')
    const body = {
      version: request.version,
      recipient_user_id: person.id,
      blocks_progress: request.blocks_progress,
    }
    let saved: IssueHumanRequest
    if (local && phone) {
      saved = await phone.request<IssueHumanRequest>(
        'todos.humanRequests.assign',
        {
          ...body,
          project_id: target.projectId,
          task_id: target.issueId,
          request_id: request.id,
          recipient_name: person.name,
        },
        undefined,
        signal
      )
    } else if (target.store === 'backend' && client?.put) {
      const path = `/v1/loop-items/${encodeURIComponent(target.issueId)}/human-requests/${encodeURIComponent(request.id)}`
      saved = await client.put<IssueHumanRequest>(path, body, signal)
    } else throw new Error('当前协作来源不可用')
    throwIfAborted(signal)
    if (
      saved.id !== request.id ||
      saved.project_id !== target.projectId ||
      saved.issue_id !== target.issueId ||
      saved.root_comment_id !== request.root_comment_id ||
      saved.version !== request.version + 1 ||
      saved.recipient_user_id !== person.id
    )
      throw new Error('未能确认指派结果，请刷新后查看')
    return local ? localRequestCapabilities(saved, userId) : saved
  }
}
