import { weworkDestinationRoute } from '@/features/notifications/scheme'
import type { SidebarDestination } from '@/features/workspace-tabs/useOpenSidebarPage'

interface AssistantPage {
  title: string
  deviceId?: string
  roleId?: string
  teamId?: string
}

export function standInSidebarPage(
  userId: number,
  { title, deviceId, roleId = '@primary', teamId }: AssistantPage
): SidebarDestination {
  return () => {
    if (!deviceId) return
    const route = weworkDestinationRoute({ kind: 'assistant', userId, deviceId, roleId })
    // A team is local to the verified assistant's device. Its saved lead owns the conversation.
    const contentRoute = teamId ? route + '&' + new URLSearchParams({ teamId }) : route
    return { kind: 'task', contentRoute, title }
  }
}

export function initialStandInTeam(
  route: string,
  userId: number,
  deviceId?: string,
  roleId?: string
) {
  if (!deviceId || !roleId) return null
  const params = new URLSearchParams(route.split('?', 2)[1])
  const id = params.get('teamId')
  if (
    !id ||
    params.get('profileId') !== roleId ||
    params.get('userId') !== String(userId) ||
    params.get('deviceId') !== deviceId
  )
    return null
  return { owner: JSON.stringify([userId, deviceId]), id }
}
