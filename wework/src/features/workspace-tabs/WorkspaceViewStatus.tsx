import type { ReactElement } from 'react'
import { DesktopViewNavigation } from '@/components/layout/DesktopViewNavigation'
import { DesktopWorkbenchSplitLayout } from '@/components/layout/DesktopWorkbenchSplitLayout'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { useOptionalWorkspaceTabs } from './workspaceTabsContextValue'

// Views that own their sidebar must keep navigation usable while their code loads or retries.
export function WorkspaceViewStatus({
  view,
  active,
  children,
}: {
  view: 'board' | 'pending'
  active: boolean
  children: ReactElement
}) {
  const workspace = useOptionalWorkspaceTabs()
  const wide = useIsDesktop()
  if (!active || !workspace?.display || workspace.focusedWindow) return children
  return (
    <DesktopWorkbenchSplitLayout
      wide={wide}
      active={active}
      unified
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row"
      sidebarTestId="workspace-status-sidebar"
      resizeTestId="workspace-status-resize"
      expandTestId="workspace-status-expand"
    >
      <div className="shrink-0 px-1">
        <DesktopViewNavigation view={view} />
      </div>
      {children}
    </DesktopWorkbenchSplitLayout>
  )
}
