import type { ReactElement } from 'react'
import { reportRendererReady } from '@/desktop/rendererStartup'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import { WorkspaceViewStatus } from './WorkspaceViewStatus'
import { WorkspaceStatusDialog } from './WorkspaceStatusDialog'
import { lazyWorkspaceView, workspaceView } from './lazyWorkspaceView'
import { workspaceViewModules } from './workspaceViewModules'

// A failed entry module cannot perform its own startup handoff. Reveal its retry UI once mounted.
function revealRetry(node: HTMLDivElement | null) {
  if (node && isElectronRuntime() && getDesktopWindowLabel() === 'main') reportRendererReady()
}

function startupStatus(
  props: { startupActive?: boolean } | { active: boolean },
  feedback: ReactElement,
  failed: boolean
) {
  const active = 'active' in props ? props.active : props.startupActive
  if (!active || !failed) return feedback
  return (
    <div className="contents" ref={revealRetry}>
      {feedback}
    </div>
  )
}

function boardStatus(
  props: { startupActive?: boolean; workspaceActive?: boolean },
  feedback: ReactElement,
  failed: boolean
) {
  return (
    <WorkspaceViewStatus view="board" active={props.workspaceActive !== false}>
      {startupStatus(props, feedback, failed)}
    </WorkspaceViewStatus>
  )
}

export const PersonalStandInWorkspace = workspaceView(workspaceViewModules.assistant, startupStatus)
export const WeworkCollaborationPlatform = workspaceView(workspaceViewModules.board, boardStatus)
export const RuntimeInteractionsPage = workspaceView(
  workspaceViewModules.pending,
  (props, feedback) => (
    <WorkspaceViewStatus view="pending" active={props.active !== false}>
      {feedback}
    </WorkspaceViewStatus>
  )
)

export const CloudTodoWorkspace = lazyWorkspaceView(
  'project-workspace',
  async () => (await import('@/features/todo/CloudTodoWorkspace')).CloudTodoWorkspace,
  boardStatus
)
export const TaskBoardView = lazyWorkspaceView(
  'task-board',
  async () => (await import('@/features/todo/TaskBoardView')).TaskBoardView
)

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
