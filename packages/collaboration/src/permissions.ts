// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  CollaborationIssue,
  CollaborationProject,
  CollaborationRole,
  CollaborationView,
} from "./types";

export function isCollaborationResourceUnavailable(cause: unknown): boolean {
  const status = cause && typeof cause === 'object' && 'status' in cause ? cause.status : null
  return status === 403 || status === 404
}

type ProjectRoleSource = Pick<
  CollaborationProject,
  "access_role" | "project_store"
>;

/** Resolve the effective role, treating a local project as owner-trusted. */
function resolveProjectRole(project: ProjectRoleSource): CollaborationRole {
  return (
    project.access_role ??
    (project.project_store === "local" ? "Owner" : "Viewer")
  );
}

export function canDeleteIssueComment(
  project: ProjectRoleSource,
  message: import('@wegent/chat-core').ProjectChatMessage,
  viewer: string | number | null | undefined
): boolean {
  const role = resolveProjectRole(project)
  const admin = role === 'Maintainer' || role === 'Owner'
  if (message.sender.type === 'user')
    return admin || (viewer != null && String(viewer) === String(message.sender.id))
  return admin && message.sender.type === 'agent' && message.metadata.execution_dispatch === 'comment_only'
}

/** Developer and above may change Issue content. */
function canModifyIssues(role: CollaborationRole): boolean {
  return role === "Owner" || role === "Maintainer" || role === "Developer";
}

export function canEditCollaborationIssue(
  issue: Pick<CollaborationIssue, "can_edit">,
): boolean {
  return issue.can_edit === true;
}

export function canCommentCollaborationIssue(
  project: ProjectRoleSource,
  issue: Pick<CollaborationIssue, "can_view_detail">,
): boolean {
  if (issue.can_view_detail === false) return false;
  return canModifyIssues(resolveProjectRole(project));
}

export function canAssignCollaborationIssue(
  project: ProjectRoleSource,
): boolean {
  return canModifyIssues(resolveProjectRole(project));
}

/** The project roster and the issue composer must agree on assignment eligibility. */
export function canDelegateIssueInProject(
  project: Partial<ProjectRoleSource> & { task_provider?: string },
): boolean {
  return (
    (project.task_provider === "local" || project.task_provider === "backend") &&
    canAssignCollaborationIssue({
      project_store: project.project_store ?? "backend",
      access_role: project.access_role,
    })
  );
}

export function canStartWorkOnCollaborationIssue(
  issue: Pick<CollaborationIssue, "can_view_detail">,
): boolean {
  return issue.can_view_detail !== false;
}

/** Only Maintainers and Owners may change an Issue's security level. */
export function canManageCollaborationIssueSecurity(
  project: ProjectRoleSource,
): boolean {
  const role = resolveProjectRole(project);
  return role === "Owner" || role === "Maintainer";
}

export interface CollaborationIssueActionPermissions {
  canEdit: boolean;
  canComment: boolean;
  canAssign: boolean;
  canStartWork: boolean;
}

export function getCollaborationIssueActionPermissions(
  project: ProjectRoleSource & Pick<CollaborationProject, "current_user_id">,
  issue: Pick<
    CollaborationIssue,
    "can_edit" | "can_view_detail" | "created_by_user_id" | "invited_only"
  >,
): CollaborationIssueActionPermissions {
  const canViewDetail = canStartWorkOnCollaborationIssue(issue);
  if (issue.invited_only)
    return {
      canEdit: canViewDetail && issue.can_edit === true,
      canComment: canViewDetail,
      canAssign: canViewDetail,
      canStartWork: false,
    };
  const canWork = canViewDetail && canModifyIssues(resolveProjectRole(project));
  return {
    canEdit: canEditCollaborationIssue(issue),
    canComment: canCommentCollaborationIssue(project, issue),
    canAssign: canViewDetail && canAssignCollaborationIssue(project),
    canStartWork: canWork,
  };
}

export function canAccessCollaborationProjectView(
  project: ProjectRoleSource,
  view: CollaborationView,
): boolean {
  const role = resolveProjectRole(project);
  if (
    view === "milestones" ||
    view === "board" ||
    view === "calendar" ||
    view === "gantt" ||
    view === "table"
  )
    return true;
  if (view === "files") return canModifyIssues(role);
  return role === "Owner" || role === "Maintainer";
}
