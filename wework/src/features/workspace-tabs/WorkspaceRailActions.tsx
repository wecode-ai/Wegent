import { memo, useMemo, useState } from 'react'
import { DialogLaunch } from '@wegent/collaboration/controls/DialogSurface'
import { SquarePen } from 'lucide-react'
import { SidebarSearchButton } from '@/components/layout/SidebarSearchButton'
import { Button } from '@wegent/collaboration/markdown/Button'
import { SIDEBAR_HEADER_ICON_BUTTON_CLASS } from '@/components/layout/paneHeaderStyles'
import {
  WorkbenchPaneHeaderActionsPortal,
  WORKSPACE_RAIL_ACTIONS_PORTAL_ID,
} from '@/components/topnav/TitlebarActionsPortal'
import {
  createExecutorClientForWorkbenchServices,
  type WorkbenchServices,
} from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { useOpenWorkspaceTask } from './useOpenWorkspaceTask'
import { WorkspaceSearchDialog } from './WorkspaceViews'

// The dialog belongs to the window. An incoming question may replace its trigger mid-search.
export const WorkspaceRailActions = memo(function WorkspaceRailActions({
  services,
}: {
  services: WorkbenchServices
}) {
  const { t } = useTranslation('common')
  const openTask = useOpenWorkspaceTask()
  const [searchOpen, setSearchOpen] = useState(false)
  const client = useMemo(
    () => (searchOpen ? createExecutorClientForWorkbenchServices(services) : null),
    [searchOpen, services]
  )
  return (
    <>
      <WorkbenchPaneHeaderActionsPortal targetId={WORKSPACE_RAIL_ACTIONS_PORTAL_ID}>
        <SidebarSearchButton
          testId="workspace-rail-search"
          label={t('workbench.search_conversations')}
          onClick={() => setSearchOpen(true)}
        />
        <Button
          variant="unstyled"
          type="button"
          data-testid="workspace-rail-new-task"
          aria-label={t('workbench.new_task')}
          tooltip={t('workbench.new_task')}
          className={SIDEBAR_HEADER_ICON_BUTTON_CLASS}
          onClick={() => openTask().startNewChat()}
        >
          <SquarePen aria-hidden="true" />
        </Button>
      </WorkbenchPaneHeaderActionsPortal>
      {client && (
        <DialogLaunch>
          <WorkspaceSearchDialog
            open
            onClose={() => setSearchOpen(false)}
            onSearchRuntimeWork={client.runtime.searchRuntimeWork}
            onOpenRuntimeTask={address => openTask().openRuntimeTask(address)}
          />
        </DialogLaunch>
      )}
    </>
  )
})
