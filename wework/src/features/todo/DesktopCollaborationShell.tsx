import { useMemo, type ReactNode } from 'react'
import { CollaborationSidebarControlContext } from '@wegent/collaboration'
import { DesktopWorkbenchSplitLayout } from '@/components/layout/DesktopWorkbenchSplitLayout'
import {
  collapseDesktopSidebar,
  expandDesktopSidebar,
  useDesktopSidebarCollapsed,
} from '@/components/layout/useDesktopSidebarCollapsed'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { useTranslation } from '@/hooks/useTranslation'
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
  const { t } = useTranslation('common')
  const { sidebarCollapsed } = useDesktopSidebarCollapsed()
  const collapsed = wide && sidebarCollapsed
  const sidebarControl = useMemo(
    () => ({
      collapsed,
      collapseLabel: t('workbench.collapse_sidebar', '收起侧边栏'),
      expandLabel: t('workbench.expand_sidebar', '展开侧边栏'),
      onCollapse: collapseDesktopSidebar,
      onExpand: expandDesktopSidebar,
    }),
    [collapsed, t]
  )
  return (
    <CollaborationSidebarControlContext.Provider value={sidebarControl}>
      <DesktopWorkbenchSplitLayout
        wide={wide}
        active={active}
        className={cn('collaboration-platform-app', wide && 'wework-collaboration-desktop')}
        sidebarTestId="collaboration-sidebar-frame"
        resizeTestId="collaboration-sidebar-resize-handle"
        expandTestId="collaboration-expand-sidebar"
        showCollapsedControls={false}
      >
        {sidebar}
        {main}
      </DesktopWorkbenchSplitLayout>
    </CollaborationSidebarControlContext.Provider>
  )
}
