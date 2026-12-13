import { useRef } from 'react'
import type { CollaborationIssue, CollaborationProject } from '../types'
import type { SharedIssueDetailPort } from './createSharedIssueDetailPort'
import type { CommentChildInput } from './useCommentAssignment'
import { issueAssigneeTarget, type IssueAssigneeTarget } from './IssueDetailDraft'
import { issueDraftFromText } from '../issueDraft'

export class ChildIssueTitleTooLongError extends Error {
  constructor() {
    super('Child Issue title must be at most 255 characters')
  }
}

export function commentChildDefaultTitle(body: string): string {
  return Array.from(issueDraftFromText(body).title).slice(0, 255).join('').trim()
}

export class ChildIssueTitleConflictError extends Error {
  readonly currentTitle: string

  constructor(currentTitle: string) {
    super('Child Issue title changed; review the current title before retrying')
    this.currentTitle = currentTitle
  }
}

/** Retain a persisted child when a later assignment fails. Never mutate its parent. */
export function useCommentChildIssue({
  port,
  project,
  parent,
  resolveTarget,
  assign,
  onCreated,
}: {
  port: Pick<SharedIssueDetailPort, 'issues'>
  project?: CollaborationProject
  parent: CollaborationIssue | null
  resolveTarget(target: IssueAssigneeTarget): Promise<IssueAssigneeTarget>
  assign(
    issue: CollaborationIssue,
    target: IssueAssigneeTarget,
    notify: boolean
  ): Promise<CollaborationIssue>
  onCreated(issue: CollaborationIssue): void
}) {
  const progress = useRef(new Map<string, { child?: CollaborationIssue; submittedTitle: string }>())
  return async (input: CommentChildInput): Promise<CollaborationIssue> => {
    if (!parent || (parent.cloud_project_id && !project) || !input.body.trim())
      throw new Error('Issue context is unavailable')
    const projectId = project?.id ?? ''
    const key = JSON.stringify([project?.project_store, projectId, parent.id, input.requestId])
    const explicitTitle = input.title?.trim()
    if (explicitTitle && Array.from(explicitTitle).length > 255)
      throw new ChildIssueTitleTooLongError()
    const target = await resolveTarget(
      (input.target && !input.target.includes(':')
        ? `user:${input.target}`
        : input.target) as IssueAssigneeTarget
    )
    const draft = issueDraftFromText(input.body)
    const resolvedTitle = explicitTitle || commentChildDefaultTitle(input.body)
    const updateChildTitle = async (current: CollaborationIssue): Promise<CollaborationIssue> => {
      try {
        const updated = await port.issues.update(current.id, {
          version: current.version,
          title: resolvedTitle,
        })
        progress.current.set(key, { child: updated, submittedTitle: resolvedTitle })
        return updated
      } catch (error) {
        let latest: CollaborationIssue
        try {
          latest = await port.issues.get(current.id)
        } catch {
          throw error
        }
        progress.current.set(key, { child: latest, submittedTitle: latest.title })
        if (latest.title !== current.title && latest.title !== resolvedTitle) {
          throw new ChildIssueTitleConflictError(latest.title)
        }
        throw error
      }
    }
    const retained = progress.current.get(key)
    let child: CollaborationIssue
    if (!retained?.child) {
      const submittedTitle = retained?.submittedTitle ?? resolvedTitle
      // Keep the original title even when the create response is lost.
      progress.current.set(key, { submittedTitle })
      child = await port.issues.create(projectId, {
        request_id: input.requestId,
        title: resolvedTitle,
        description: project
          ? `${draft.description}\n\n[$#${parent.sequence_number} ${parent.title.replaceAll('[', '').replaceAll(']', '')}](wework-issue://${encodeURIComponent(project.id)}/${encodeURIComponent(parent.id)})`
          : draft.description,
        parent_id: parent.id,
        priority: parent.priority,
        ...(target.startsWith('user:')
          ? { assignee_user_id: Number(target.slice(5)), notify_assignee: true }
          : {}),
        ...(!project && target.startsWith('agent:') ? { assignee_agent_id: target.slice(6) } : {}),
        ...(!project && target.startsWith('group:') ? { assignee_group_id: target.slice(6) } : {}),
      })
      progress.current.set(key, { child, submittedTitle: child.title })
      // If an earlier create succeeded server-side before the client lost its response,
      // the idempotent retry returns the existing child with its older title. Reconcile
      // the same child to the user's updated title instead of silently keeping the old one.
      if (
        input.title?.trim() &&
        resolvedTitle !== submittedTitle &&
        child.title !== resolvedTitle
      ) {
        if (child.title !== submittedTitle) throw new ChildIssueTitleConflictError(child.title)
        child = await updateChildTitle(child)
      }
    } else if (input.title?.trim() && resolvedTitle !== retained.submittedTitle) {
      // A preceding assignment retry may have fetched a different title without
      // the user having seen it. Reconcile that title before applying their edit.
      if (
        retained.child.title !== retained.submittedTitle &&
        retained.child.title !== resolvedTitle
      ) {
        progress.current.set(key, { child: retained.child, submittedTitle: retained.child.title })
        throw new ChildIssueTitleConflictError(retained.child.title)
      }
      child = await updateChildTitle(retained.child)
    } else {
      child = await port.issues.get(retained.child.id)
      progress.current.set(key, { child, submittedTitle: retained.submittedTitle })
    }
    if (target && issueAssigneeTarget(child) !== target) {
      child = await assign(child, target, true)
      const submittedTitle = progress.current.get(key)?.submittedTitle ?? resolvedTitle
      progress.current.set(key, { child, submittedTitle })
    }
    onCreated(child)
    return child
  }
}
