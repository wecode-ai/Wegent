// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  CollaborationPlatformLocation,
  CollaborationPlatformRootView,
  CollaborationWorkspaceView,
} from '@wegent/collaboration'

const ROOT_PATHS: Record<CollaborationPlatformRootView, string> = {
  templates: '/resource-library?type=template',
  home: '/collaboration',
  projects: '/collaboration/projects',
  agents: '/collaboration/agents',
  teams: '/collaboration/teams',
  devices: '/collaboration/devices',
  inbox: '/collaboration/inbox',
  // Stand-in management is provided only by the desktop host.
  'stand-in': '/collaboration',
  'issues-assigned': '/collaboration/assigned',
  'issues-created': '/collaboration/created',
  'issues-participating': '/collaboration/participating',
}

export function collaborationRootViewForPath(
  pathname: string
): CollaborationPlatformRootView | null {
  return (
    (Object.keys(ROOT_PATHS) as CollaborationPlatformRootView[]).find(
      view => ROOT_PATHS[view] === pathname
    ) ?? null
  )
}

export function collaborationLocationPath(location: CollaborationPlatformLocation): string {
  if (!location.workspaceId) {
    if (location.projectId && location.issueId) {
      return `/collaboration/${encodeURIComponent(location.projectId)}/issues/${encodeURIComponent(location.issueId)}`
    }
    if (location.rootView === 'agents' && location.agentTeamProjectId !== undefined) {
      return `${ROOT_PATHS.agents}?teamProject=${encodeURIComponent(location.agentTeamProjectId)}`
    }
    return ROOT_PATHS[location.rootView ?? 'home']
  }
  const workspaceBase = `/collaboration/workspaces/${encodeURIComponent(location.workspaceId)}`
  if (!location.projectId) {
    const suffix: Record<CollaborationWorkspaceView, string> = {
      home: '',
      projects: '/projects',
      members: '/members',
      agents: '/agents',
      'collaboration-participants': '/participants',
      'collaboration-groups': '/collaboration-groups',
      'execution-environments': '/execution-environments',
      settings: '/settings',
    }
    return `${workspaceBase}${suffix[location.workspaceView]}`
  }
  const projectBase = `${workspaceBase}/projects/${encodeURIComponent(location.projectId)}`
  const params = new URLSearchParams()
  if (location.projectView !== 'board') params.set('view', location.projectView)
  if (location.projectView === 'manage' && location.projectSettingsSection) {
    params.set('section', location.projectSettingsSection)
  }
  const search = params.toString()
  const query = search ? `?${search}` : ''
  return location.issueId
    ? `${projectBase}/issues/${encodeURIComponent(location.issueId)}${query}`
    : `${projectBase}${query}`
}
