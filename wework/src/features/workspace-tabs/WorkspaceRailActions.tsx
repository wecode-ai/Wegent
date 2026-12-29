import { useMemo, useState } from 'react'
import { DialogLaunch } from '@wegent/collaboration/controls/DialogSurface'
import { Search, SquarePen } from 'lucide-react'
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
export function WorkspaceRailActions({ services }: { services: WorkbenchServices }) {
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
        <Button
          variant="unstyled"
          type="button"
          data-testid="workspace-rail-search"
          className="electron-titlebar-interactive-region flex h-11 min-w-11 items-center gap-1.5 rounded-lg bg-text-primary/[0.05] px-2 text-sm text-text-secondary hover:bg-text-primary/[0.08] hover:text-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus md:h-7"
          onClick={() => setSearchOpen(true)}
        >
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{t('workbench.search_conversations')}</span>
        </Button>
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
}
