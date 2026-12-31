import type { CollaborationPage, CollaborationPlatformLocation } from '@wegent/collaboration'
import { weworkDestinationRoute } from '@/features/notifications/scheme'
import { initialLocation } from './weworkCollaborationRuntime'

export function collaborationPageRoute(page: CollaborationPage): string {
  if (page.projectId) {
    return weworkDestinationRoute({
      kind: 'board',
      projectId: page.projectId,
      projectStore: page.collaborationDomain === 'local' ? 'local' : 'backend',
      itemId: page.issueId ?? undefined,
    })
  }
  if (page.issueId) return weworkDestinationRoute({ kind: 'personal-issue', issueId: page.issueId })
  const params = new URLSearchParams()
  if (page.workspaceId) params.set('workspaceId', page.workspaceId)
  else if (page.rootView && page.rootView !== 'home') params.set('rootView', page.rootView)
  if (page.collaborationDomain === 'cloud') params.set('collaborationDomain', 'cloud')
  return params.size ? `/todo?${params}` : '/todo'
}

// Projects and focused Issues already have their own routes. A new tab can
// also start on a workspace or one of the sidebar's top-level pages.
export function collaborationEntryLocation(route?: string): CollaborationPlatformLocation {
  const params = new URLSearchParams(route?.split('?', 2)[1])
  const location: CollaborationPlatformLocation = {
    ...initialLocation,
    collaborationDomain: params.get('collaborationDomain') === 'cloud' ? 'cloud' : 'local',
  }
  const workspaceId = params.get('workspaceId')
  if (workspaceId) return { ...location, workspaceId }
  const rootView = params.get('rootView')
  switch (rootView) {
    case 'projects':
    case 'agents':
    case 'teams':
    case 'devices':
    case 'templates':
    case 'issues-assigned':
    case 'issues-created':
    case 'issues-participating':
      return { ...location, rootView }
    default:
      return location
  }
}
