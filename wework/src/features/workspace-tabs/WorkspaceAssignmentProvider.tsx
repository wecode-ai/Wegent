import { useContext, type ReactNode } from 'react'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useIssueAssignmentCount } from '@/features/todo/useIssueAssignmentCount'
import { useTranslation } from '@/hooks/useTranslation'
import { WorkspaceTabText } from './CollaborationTabExposure'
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

export function IssueAssignmentBadge() {
  const count = useContext(AssignmentCountContext)
  const { t } = useTranslation('common')
  if (count == null) return null
  const title = t('workbench.collaboration_assignment_count', {
    title: t('workbench.workspace_tab_board'),
    count,
  })
  return (
    <WorkspaceTabText
      exposure={count === 0 ? undefined : 'assignment_visible'}
      title={title}
      aria-label={title}
      data-testid="workspace-tab-issue-assignment-count"
      className="shrink-0 rounded-full bg-text-primary/[0.07] px-1.5 text-xs font-normal tabular-nums text-text-secondary"
    >
      {count}
    </WorkspaceTabText>
  )
}
