// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { projectWebPath } from '@wegent/collaboration/weworkLinks'
import type {
  CollaborationPlatformLocation,
  CollaborationPlatformRootView,
  CollaborationProject,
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

// Web boards and settings need a workspace. Direct issue links can stand alone.
export function canOpenProject(
  project: CollaborationProject
): project is CollaborationProject & { workspace_id: string } {
  return Boolean(project.workspace_id)
}

export function collaborationLocationPath(location: CollaborationPlatformLocation): string {
  if (!location.workspaceId) {
    if (location.projectId && location.issueId) {
      return projectWebPath(location.projectId, null, location.issueId)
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
  const params = new URLSearchParams()
  if (location.projectView !== 'board' || location.explicitBoard)
    params.set('view', location.projectView)
  if (location.projectView === 'manage' && location.projectSettingsSection) {
    params.set('section', location.projectSettingsSection)
  }
  const search = params.toString()
  const query = search ? `?${search}` : ''
  return projectWebPath(location.projectId, location.workspaceId, location.issueId) + query
}

interface WorkbenchLocation {
  installationId?: string
  native?: boolean
  loc?: string
}

export function parseWorkbenchLocation(query: Pick<URLSearchParams, 'get'>): WorkbenchLocation {
  if (query.get('view') || query.get('surface') || query.get('mode')) return { native: true }
  const installationId = query.get('workbench')
  if (!installationId) return {}
  const loc = query.get('loc')
  return {
    installationId,
    ...(loc && loc.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(loc) ? { loc } : {}),
  }
}

export function workbenchPath(pathname: string, target: WorkbenchLocation) {
  if (target.native) return pathname + '?view=board'
  if (!target.installationId) return pathname
  const params = new URLSearchParams({ workbench: target.installationId })
  if (target.loc) params.set('loc', target.loc)
  return pathname + '?' + params.toString()
}
