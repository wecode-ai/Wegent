import type { ReactNode } from 'react'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useIssueAssignmentCount } from '@/features/todo/useIssueAssignmentCount'
import { AssignmentCountContext, useWorkspaceTabs } from './workspaceTabsContextValue'

export function WorkspaceAssignmentProvider({
  children,
  enabled,
}: {
  children: ReactNode
  enabled: boolean
}) {
  const cloud = useOptionalCloudConnection()
  const { focusedWindow } = useWorkspaceTabs()
  const count = useIssueAssignmentCount(cloud, enabled && !focusedWindow)
  return <AssignmentCountContext.Provider value={count}>{children}</AssignmentCountContext.Provider>
}
