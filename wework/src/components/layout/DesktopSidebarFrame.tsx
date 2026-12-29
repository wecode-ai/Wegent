import {
  useWorkspaceTabPortalTargetId,
  usePortalTargetRef,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { useId, type PointerEventHandler, type ReactNode } from 'react'
import {
  defaultAppearance,
  getWorkbenchBackground,
  useOptionalAppearance,
} from '@/features/appearance'
import { getPlatform } from '@/lib/platform'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { cn } from '@/lib/utils'
import { DesktopSidebarResizeHandle } from './DesktopSidebarResizeHandle'

interface DesktopSidebarFrameProps {
  children: ReactNode
  width: number
  collapsed: boolean
  resizing: boolean
  containerTestId: string
  resizeTestId?: string
  as?: 'aside' | 'div'
  frameless?: boolean
  onResizeStart?: PointerEventHandler<HTMLElement>
  onPointerEnter?: PointerEventHandler<HTMLElement>
  onPointerLeave?: PointerEventHandler<HTMLElement>
}

export function DesktopSidebarFrame({
  children,
  width,
  collapsed,
  resizing,
  containerTestId,
  resizeTestId = 'sidebar-resize-handle',
  as: Container = 'aside',
  frameless = false,
  onResizeStart,
  onPointerEnter,
  onPointerLeave,
}: DesktopSidebarFrameProps) {
  const sidebarId = useId()
  const collapsedFrame = usePortalTargetRef(
    useWorkspaceTabPortalTargetId('collapsed-workspace-sidebar')
  )
  const appearance = useOptionalAppearance()
  const background = getWorkbenchBackground(
    appearance?.appearance ?? defaultAppearance,
    appearance?.resolvedMode ?? 'light'
  )
  const hasSidebarImage = Boolean(background.imagePath && background.inSidebar)
  const isWindowsDesktop = isElectronRuntime() && getPlatform() === 'win'
  const hidden = !frameless && collapsed

  return (
    <Container
      ref={hidden ? collapsedFrame : undefined}
      id={sidebarId}
      data-testid={containerTestId}
      data-sidebar-translucent={
        !frameless && isWindowsDesktop && !hasSidebarImage ? 'false' : undefined
      }
      aria-hidden={hidden}
      inert={hidden}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={
        frameless
          ? 'contents'
          : cn(
              'group/sidebar relative h-full shrink-0 overflow-visible transition-[width,background-color] duration-[300ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none will-change-[width] max-md:max-w-[calc(100dvw-3rem)]',
              hasSidebarImage ? 'bg-background/25' : 'bg-[rgb(var(--color-sidebar))]',
              resizing && 'transition-none',
              hidden && 'pointer-events-none'
            )
      }
      style={frameless ? undefined : { width: hidden ? 0 : width }}
    >
      {children}
      {!frameless && !hidden && onResizeStart && (
        <DesktopSidebarResizeHandle
          testId={resizeTestId}
          sidebarId={sidebarId}
          width={width}
          className="after:-translate-x-full"
          onResizeStart={onResizeStart}
        />
      )}
    </Container>
  )
}
