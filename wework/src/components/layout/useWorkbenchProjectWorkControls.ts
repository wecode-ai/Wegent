import { useMemo } from 'react'
import { findRuntimeTask } from '@wegent/chat-core/runtime-task-lookup'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import type { ProjectWorkControls } from '@/components/chat/ChatInput'
import type { WorkbenchPaneIdentity } from './workbenchPaneIdentity'
import { requestProjectCreateMode, requestProjectWorkspaceBinding } from './workbenchShellEvents'

export function useWorkbenchProjectWorkControls({
  pane,
  enableShellProjectActions = false,
  standaloneTaskScope,
}: {
  pane: WorkbenchPaneIdentity
  enableShellProjectActions?: boolean
  standaloneTaskScope?: ProjectWorkControls['standaloneTaskScope']
}): ProjectWorkControls {
  const {
    state,
    projectExecutionMode,
    setProjectExecutionMode,
    projectWorktreeBranch,
    setProjectWorktreeBranch,
    selectProject,
    selectProjectWorkspace,
    selectStandaloneDevice,
  } = useWorkbenchPaneContext()
  const currentProject = pane.currentProject

  return useMemo(
    () => ({
      standaloneTaskScope,
      projects: state.projects,
      devices: state.devices,
      runtimeWork: state.runtimeWork,
      currentProject,
      currentProjectId: currentProject?.id,
      currentStandaloneDeviceId: state.standaloneDeviceId,
      currentRuntimeDeviceId: pane.currentRuntimeTask?.deviceId ?? null,
      currentRuntimeTask: pane.currentRuntimeTask,
      selectedDeviceWorkspaceId: state.selectedDeviceWorkspaceId,
      pendingProjectWorkspaceProjectId: state.pendingProjectWorkspaceProjectId,
      executionMode: pane.currentRuntimeTask
        ? (findRuntimeTask(state.runtimeWork, pane.currentRuntimeTask)?.workspaceKind ??
            pane.currentRuntimeTask.workspaceKind) === 'worktree'
          ? 'git_worktree'
          : 'current_workspace'
        : projectExecutionMode,
      executionModeLocked: Boolean(pane.currentRuntimeTask),
      onSelectProject: selectProject,
      onSelectStandaloneDevice: selectStandaloneDevice,
      onSelectProjectWorkspace: selectProjectWorkspace,
      onBindProjectWorkspace: enableShellProjectActions
        ? requestProjectWorkspaceBinding
        : (projectId: number) => {
            selectProject(projectId)
          },
      onExecutionModeChange: setProjectExecutionMode,
      onCreateProjectMode: enableShellProjectActions ? requestProjectCreateMode : undefined,
      worktreeBranch: projectWorktreeBranch,
      onWorktreeBranchChange: setProjectWorktreeBranch,
    }),
    [
      currentProject,
      enableShellProjectActions,
      standaloneTaskScope,
      pane.currentRuntimeTask,
      projectExecutionMode,
      projectWorktreeBranch,
      selectProject,
      selectProjectWorkspace,
      selectStandaloneDevice,
      setProjectExecutionMode,
      setProjectWorktreeBranch,
      state.devices,
      state.pendingProjectWorkspaceProjectId,
      state.projects,
      state.runtimeWork,
      state.selectedDeviceWorkspaceId,
      state.standaloneDeviceId,
    ]
  )
}
