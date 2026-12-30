import { memo } from 'react'
import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { DshMenuActions } from '@/features/dsh-runtime/DshMenuActions'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import type { ProjectWithTasks } from '@/types/api'
import type { EnvironmentInfo } from '@/types/environment'
import type { WorkspaceTarget } from '@/types/workspace-files'
import { PANE_HEADER_BUTTON_CLASS } from '../paneHeaderStyles'

interface WorkspaceToolbarExtensionsProps {
  deviceId?: string
  taskId?: string
  workspacePath?: string | null
  currentProject: ProjectWithTasks | null
  environmentInfo: EnvironmentInfo
  workspaceTarget: WorkspaceTarget | null
}

export const WorkspaceToolbarExtensions = memo(function WorkspaceToolbarExtensions({
  deviceId,
  taskId,
  workspacePath,
  currentProject,
  environmentInfo,
  workspaceTarget,
}: WorkspaceToolbarExtensionsProps) {
  return (
    <>
      {deviceId !== undefined && taskId !== undefined && (
        <DshMenuActions
          args={{ deviceId, taskId, workspacePath }}
          buttonClassName={PANE_HEADER_BUTTON_CLASS}
          location="conversation.toolbar"
        />
      )}
      <DshMenuActions buttonClassName={PANE_HEADER_BUTTON_CLASS} location="workspace.toolbar" />
      <div className="contents" data-testid="workspace-toolbar-extension-actions">
        <DshContributionSlotSurface
          attachedClassName="contents"
          props={{ currentProject, environmentInfo, workspaceTarget }}
          slot={WEWORK_DSH_SLOTS.workspaceToolbarAction}
        />
      </div>
    </>
  )
})
