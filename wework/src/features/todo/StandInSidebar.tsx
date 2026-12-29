import { useCallback, useMemo, type ReactNode } from 'react'
import { SidebarToolActionsContext } from '@/components/layout/sidebarToolContext'
import { SidebarTools } from '@/components/layout/SidebarTools'
import { useTranslation } from '@/hooks/useTranslation'
import { useStandInSchedules } from './standInScheduleContext'
import { StandInDirectoryHeading } from './StandInDirectoryHeading'
import { DesktopViewNavigation } from '@/components/layout/DesktopViewNavigation'
import {
  usePortalTargetRef,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'

function StandInMenuActions({ close }: { close: () => void }) {
  const target = usePortalTargetRef(useWorkspaceTabPortalTargetId('stand-in-sidebar-action'))
  // A portal bubbles through the owning page's React tree. Listen on its DOM
  // parent so the item handles the click before the popover is dismissed.
  const parent = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      node.addEventListener('click', close)
      return () => node.removeEventListener('click', close)
    },
    [close]
  )
  return (
    <div ref={parent}>
      <div ref={target} />
    </div>
  )
}

/** The overview owns the directory, including device and account selection. */
export function StandInSidebar({ searchAction }: { searchAction?: ReactNode }) {
  const { t } = useTranslation('common')
  const schedules = useStandInSchedules()
  const actions = useMemo(
    () =>
      schedules ? new Map([['automations.navigation', () => schedules.show('personal')]]) : null,
    [schedules]
  )
  const create = usePortalTargetRef(useWorkspaceTabPortalTargetId('stand-in-sidebar-create'))
  const list = usePortalTargetRef(useWorkspaceTabPortalTargetId('stand-in-sidebar-list'))
  const teams = usePortalTargetRef(useWorkspaceTabPortalTargetId('stand-in-sidebar-teams'))
  return (
    <SidebarToolActionsContext.Provider value={actions}>
      <DesktopViewNavigation
        view="assistant"
        menuActions={close => <StandInMenuActions close={close} />}
        searchAction={searchAction}
        action={
          <StandInDirectoryHeading
            actions={
              <>
                <SidebarTools placement="shortcut" view="assistant" showLabel />
                <div className="empty:hidden" ref={create} />
              </>
            }
          >
            <span className="block truncate">{t('standIn.assignment.assistants')}</span>
          </StandInDirectoryHeading>
        }
      />
      <div className="sidebar-directory min-h-0 flex-1 overflow-y-auto">
        <div ref={list} />
        <div ref={teams} />
      </div>
    </SidebarToolActionsContext.Provider>
  )
}
