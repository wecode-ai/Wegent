import type { ReactNode } from 'react'
import { WorkbenchBackground } from '@/features/appearance'
import { DesktopSidebarFrame } from './DesktopSidebarFrame'
import { DesktopWindowControls } from './DesktopWindowControls'
import { DesktopWorkbenchFrame } from './DesktopWorkbenchFrame'
import { WorkspaceSidebarHost } from './WorkspaceSidebarHost'
import {
  useDesktopSidebarCollapsed,
  useDesktopSidebarToggleRequest,
} from './useDesktopSidebarCollapsed'
import { useResizableSidebar } from './useResizableSidebar'

export function DesktopWorkbenchSplitLayout({
  children: [sidebar, main],
  wide,
  active,
  className,
  sidebarTestId,
  resizeTestId,
  expandTestId,
  frameTestId,
  unified,
  overlay = false,
  showCollapsedControls = !unified,
}: {
  children: [sidebar: ReactNode, main: ReactNode]
  wide: boolean
  active: boolean
  className: string
  sidebarTestId: string
  resizeTestId: string
  expandTestId: string
  frameTestId?: string
  unified: boolean
  overlay?: boolean
  showCollapsedControls?: boolean
}) {
  const { sidebarCollapsed, setSidebarCollapsed } = useDesktopSidebarCollapsed()
  useDesktopSidebarToggleRequest(() => setSidebarCollapsed(!sidebarCollapsed), active && wide)
  const { sidebarWidth, resizing, handleResizeStart } = useResizableSidebar({
    onCollapse: () => setSidebarCollapsed(true),
  })

  return (
    <div className={className}>
      {wide && !overlay && <WorkbenchBackground />}
      <DesktopSidebarFrame
        as="div"
        containerTestId={sidebarTestId}
        resizeTestId={resizeTestId}
        width={sidebarWidth}
        collapsed={sidebarCollapsed}
        resizing={resizing}
        onResizeStart={handleResizeStart}
        frameless={!wide}
      >
        <div className={wide ? 'h-full overflow-hidden' : 'contents'}>
          <div
            className={wide ? 'h-full' : 'contents'}
            style={wide ? { width: sidebarWidth } : undefined}
          >
            {unified ? <WorkspaceSidebarHost>{sidebar}</WorkspaceSidebarHost> : sidebar}
          </div>
        </div>
      </DesktopSidebarFrame>
      <DesktopWorkbenchFrame frameless={!wide} transparent={overlay} testId={frameTestId}>
        {showCollapsedControls && wide && sidebarCollapsed && (
          <div className="flex h-[38px] shrink-0 items-center px-2">
            <DesktopWindowControls
              sidebarCollapsed
              onToggleSidebar={() => setSidebarCollapsed(false)}
              toggleTestId={expandTestId}
            />
          </div>
        )}
        {main}
      </DesktopWorkbenchFrame>
    </div>
  )
}
