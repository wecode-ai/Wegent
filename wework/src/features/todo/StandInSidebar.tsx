import type { ReactNode } from 'react'
import { DesktopViewNavigation } from '@/components/layout/DesktopViewNavigation'
import {
  usePortalTargetRef,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'

/** The overview owns the directory, including device and account selection. */
export function StandInSidebar({ assistantBadge }: { assistantBadge?: ReactNode }) {
  const action = usePortalTargetRef(useWorkspaceTabPortalTargetId('stand-in-sidebar-action'))
  const list = usePortalTargetRef(useWorkspaceTabPortalTargetId('stand-in-sidebar-list'))
  const teams = usePortalTargetRef(useWorkspaceTabPortalTargetId('stand-in-sidebar-teams'))
  return (
    <>
      <DesktopViewNavigation
        view="assistant"
        assistantBadge={assistantBadge}
        action={<div className="min-w-0 flex-1 empty:hidden" ref={action} />}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-1">
        <div ref={list} />
        <div ref={teams} />
      </div>
    </>
  )
}
