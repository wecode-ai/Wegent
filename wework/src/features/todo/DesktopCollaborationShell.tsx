import type { ReactNode } from 'react'
import { DesktopWorkbenchSplitLayout } from '@/components/layout/DesktopWorkbenchSplitLayout'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { cn } from '@/lib/utils'

export function DesktopCollaborationShell({
  sidebar,
  main,
  active,
}: {
  sidebar: ReactNode
  main: ReactNode
  active: boolean
}) {
  const wide = useIsDesktop(768)
  return (
    <DesktopWorkbenchSplitLayout
      wide={wide}
      active={active}
      className={cn('collaboration-platform-app', wide && 'wework-collaboration-desktop')}
      sidebarTestId="collaboration-sidebar-frame"
      resizeTestId="collaboration-sidebar-resize-handle"
      expandTestId="collaboration-expand-sidebar"
    >
      {sidebar}
      {main}
    </DesktopWorkbenchSplitLayout>
  )
}
