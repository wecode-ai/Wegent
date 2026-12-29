import { useIndependentIssues } from './independentIssuesContext'
import { Activity, useMemo, type ReactNode } from 'react'
import { DesktopViewNavigation } from '@/components/layout/DesktopViewNavigation'
import { DesktopSidebarNavItem } from '@/components/layout/DesktopSidebarPrimitives'
import { Plus } from 'lucide-react'
import { CollaborationSidebarControlContext } from '@wegent/collaboration'
import { ScrollAreaContent, ScrollAreaViewport } from '@wegent/collaboration/controls/ScrollArea'
import { DesktopWorkbenchSplitLayout } from '@/components/layout/DesktopWorkbenchSplitLayout'
import { SidebarScrollArea } from '@/components/layout/WorkbenchScrollbar'
import {
  collapseDesktopSidebar,
  expandDesktopSidebar,
  useDesktopSidebarCollapsed,
} from '@/components/layout/useDesktopSidebarCollapsed'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'

export function DesktopCollaborationHeader({
  actions,
  createIssue,
  createIssueLabel,
}: {
  actions?: ReactNode
  createIssue?: () => void
  createIssueLabel: string
}) {
  return (
    <div className="collaboration-workbench-header px-1">
      <DesktopViewNavigation
        view="board"
        headerActions={actions}
        action={
          createIssue && (
            <DesktopSidebarNavItem
              icon={Plus}
              label={createIssueLabel}
              testId="collaboration-primary-create-issue"
              onClick={createIssue}
            />
          )
        }
      />
    </div>
  )
}

export function DesktopCollaborationList({
  primary,
  children,
}: {
  primary: ReactNode
  children: ReactNode
}) {
  return (
    <SidebarScrollArea testIdPrefix="collaboration-projects">
      <ScrollAreaViewport
        className="sidebar-worklists-viewport overscroll-contain"
        data-testid="collaboration-projects-scroll"
      >
        <ScrollAreaContent className="px-2">
          {primary}
          {children}
        </ScrollAreaContent>
      </ScrollAreaViewport>
    </SidebarScrollArea>
  )
}

export function DesktopCollaborationShell({
  sidebar,
  main,
  active,
  unified,
  wide,
}: {
  sidebar: ReactNode
  main: ReactNode
  active: boolean
  unified: boolean
  wide: boolean
}) {
  const { editor, creatingInPane } = useIndependentIssues() ?? {}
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
    <CollaborationSidebarControlContext.Provider value={unified ? null : sidebarControl}>
      <DesktopWorkbenchSplitLayout
        wide={wide}
        active={active}
        className={cn('collaboration-platform-app', wide && 'wework-collaboration-desktop')}
        sidebarTestId="collaboration-sidebar-frame"
        resizeTestId="collaboration-sidebar-resize-handle"
        expandTestId="collaboration-expand-sidebar"
        showCollapsedControls={false}
        unified={unified}
      >
        {sidebar}
        <>
          <Activity mode={creatingInPane ? 'hidden' : 'visible'}>{main}</Activity>
          {editor && (
            <div
              className={creatingInPane ? 'collaboration-platform-main' : 'contents'}
              role={creatingInPane ? 'main' : undefined}
            >
              {editor}
            </div>
          )}
        </>
      </DesktopWorkbenchSplitLayout>
    </CollaborationSidebarControlContext.Provider>
  )
}
