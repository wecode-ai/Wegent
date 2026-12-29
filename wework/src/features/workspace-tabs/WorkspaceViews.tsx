import { lazyWorkspaceView, workspaceView } from './lazyWorkspaceView'
import { workspaceViewModules } from './workspaceViewModules'

export const PersonalStandInWorkspace = workspaceView(workspaceViewModules.assistant)
export const WeworkCollaborationPlatform = workspaceView(workspaceViewModules.board)
export const RuntimeInteractionsPage = workspaceView(workspaceViewModules.pending)

export const AITableView = lazyWorkspaceView(
  'ai-table',
  async () => (await import('@/features/todo/AITableView')).AITableView
)
