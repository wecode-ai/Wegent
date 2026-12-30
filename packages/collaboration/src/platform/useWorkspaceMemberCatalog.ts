import { useCallback } from 'react'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationWorkspace } from '../types'
import { usePanelData } from './usePanelData'

export function useWorkspaceMemberCatalog(
  api: SharedWorkspaceApi,
  workspaces: CollaborationWorkspace[],
  enabled: boolean
) {
  const loadMembers = useCallback(async (): Promise<Record<string, Map<string, string>>> => {
    if (!api.workspaces) return {}
    const entries = await Promise.all(
      workspaces.map(async workspace => {
        const members = await api.workspaces!.listMembers(workspace.id)
        const names = new Map(members.map(member => [String(member.user_id), member.user_name]))
        return [workspace.id, names] as const
      })
    )
    return Object.fromEntries(entries)
  }, [api, workspaces])
  const members = usePanelData(loadMembers, enabled && Boolean(api.workspaces))
  return members.error !== undefined ? {} : (members.data ?? {})
}
