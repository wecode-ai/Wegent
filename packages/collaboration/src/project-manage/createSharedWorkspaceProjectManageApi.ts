// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type {
  CollaborationIssue,
  CollaborationMember,
  CollaborationProject,
  CollaborationUser,
} from '../types'
import type { ProjectManageApi } from './types'

export interface SharedProjectManageWorkspaceApi {
  projects: Pick<SharedWorkspaceApi['projects'], 'get' | 'update'>
  issues: Pick<SharedWorkspaceApi['issues'], 'getBoardSnapshot'>
  workspaces?: SharedWorkspaceApi['workspaces']
  members: SharedWorkspaceApi['members']
}

export function createSharedWorkspaceProjectManageApi(
  api: SharedProjectManageWorkspaceApi
): ProjectManageApi<
  CollaborationProject,
  CollaborationMember,
  CollaborationIssue,
  CollaborationUser
> {
  return {
    getProject: projectId => api.projects.get(projectId),
    listMembers: projectId => api.members.list(projectId),
    listItems: async projectId => {
      const snapshot = await api.issues.getBoardSnapshot(projectId)
      return { items: snapshot.items }
    },
    listReporterGroups: api.workspaces
      ? async () => (await api.workspaces!.list()).filter(space => space.location === 'cloud')
      : undefined,
    searchUsers: async query => ({
      users: await api.members.searchUsers(query),
    }),
    addMember: (projectId, userId, role) =>
      api.members.add(projectId, userId, role === 'Owner' ? undefined : role),
    updateMember: (projectId, userId, values) =>
      api.members.update(projectId, userId, {
        role: values.role,
        capabilityDescription: values.capability_description,
      }),
    removeMember: (projectId, userId) => api.members.remove(projectId, userId),
    updateProject: (projectId, values) =>
      api.projects.update(projectId, {
        version: values.version,
        name: values.name,
        description: values.description,
        tagChange: values.tag_change,
        tags: values.tags,
        visibility: values.visibility,
        publicAccess: values.public_access,
        membershipMode: values.membership_mode,
        feedbackReporters: values.feedback_reporters,
        defaultIssueSecurity: values.default_issue_security,
        providerConfig: values.provider_config,
        boardConfig: values.board_config,
        boardViews: values.board_views,
        cardDisplay: values.card_display,
      }),
  }
}
