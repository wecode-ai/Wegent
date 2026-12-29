import { WorkspaceStatusDialog } from './WorkspaceStatusDialog'
import { lazyWorkspaceView, workspaceView } from './lazyWorkspaceView'
import { workspaceViewModules } from './workspaceViewModules'

export const PersonalStandInWorkspace = workspaceView(workspaceViewModules.assistant)
export const WeworkCollaborationPlatform = workspaceView(workspaceViewModules.board)
export const RuntimeInteractionsPage = workspaceView(workspaceViewModules.pending)

export const AITableView = lazyWorkspaceView(
  'ai-table',
  async () => (await import('@/features/todo/AITableView')).AITableView
)

export const WorkspaceAppSidebarContent = workspaceView(workspaceViewModules.appSidebar)
export const WorkspaceSearchDialog = workspaceView(
  workspaceViewModules.search,
  ({ onClose }, feedback) => (
    <WorkspaceStatusDialog
      labelKey="workbench.search_conversations"
      closeTestId="workspace-search-load-close"
      onClose={onClose}
    >
      {feedback}
    </WorkspaceStatusDialog>
  )
)
