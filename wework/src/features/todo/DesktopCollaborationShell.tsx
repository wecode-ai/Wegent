import { useIndependentIssues } from './independentIssuesContext'
import {
  Activity,
  createContext,
  useCallback,
  useContext,
  useImperativeHandle,
  useMemo,
  useRef,
  type ReactNode,
  type Ref,
} from 'react'
import {
  CollaborationPageNavigation,
  type OpenCollaborationPage,
  type CollaborationPlatformLocation,
  type CollaborationProject,
} from '@wegent/collaboration'
import { useOpenSidebarPage } from '@/features/workspace-tabs/useOpenSidebarPage'
import { collaborationPageRoute } from './collaborationPageRoute'
import { weworkDestinationRoute, type WeworkDestination } from '@/features/notifications/scheme'
import { OpenWorkspacePageAction } from '@/features/workspace-tabs/OpenWorkspacePageAction'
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

const PageRoute = createContext<() => string>(() => '/todo')
type IssuePage = Extract<WeworkDestination, { kind: 'board' | 'personal-issue' }>
const PersonalDetail = createContext<Ref<IssuePage>>(null)

// Personal lists keep multiple details mounted. Only the visible detail owns the deep link.
export function ActiveIssuePage({
  active,
  issueId,
  project,
  children,
}: {
  active: boolean
  issueId: string
  project?: CollaborationProject | null
  children?: ReactNode
}) {
  const detail = useContext(PersonalDetail)
  const projectId = project?.id
  const projectStore = project?.project_store
  useImperativeHandle(
    active ? detail : null,
    (): IssuePage => {
      return projectId
        ? { kind: 'board', projectId, projectStore, itemId: issueId }
        : { kind: 'personal-issue', issueId }
    },
    [issueId, projectId, projectStore]
  )
  return children ?? null
}

export function DesktopCollaborationHeader({
  actions,
  createIssue,
  createIssueLabel,
}: {
  actions?: ReactNode
  createIssue?: () => void
  createIssueLabel: string
}) {
  const contentRoute = useContext(PageRoute)
  return (
    <div className="collaboration-workbench-header px-1">
      <DesktopViewNavigation
        view="board"
        searchAction={actions}
        menuActions={close => <OpenWorkspacePageAction contentRoute={contentRoute} close={close} />}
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
    <SidebarScrollArea testIdPrefix="collaboration-projects" className="px-1">
      <ScrollAreaViewport
        className="sidebar-worklists-viewport overscroll-contain"
        data-testid="collaboration-projects-scroll"
      >
        <ScrollAreaContent className="sidebar-directory">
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
  location,
  personalIssueId,
}: {
  location: CollaborationPlatformLocation
  personalIssueId?: string | null
  sidebar: ReactNode
  main: ReactNode
  active: boolean
  unified: boolean
  wide: boolean
}) {
  const detail = useRef<IssuePage>(null)
  const openSidebarPage = useOpenSidebarPage()
  const openPage = useCallback<OpenCollaborationPage>(
    (event, destination, extraItems, menuTestId) =>
      openSidebarPage(
        event,
        () => {
          const page = destination()
          return { kind: 'board', contentRoute: collaborationPageRoute(page), title: page.title }
        },
        extraItems,
        menuTestId
      ),
    [openSidebarPage]
  )
  const contentRoute = useCallback(() => {
    if (personalIssueId)
      return weworkDestinationRoute({ kind: 'personal-issue', issueId: personalIssueId })
    if (detail.current) return weworkDestinationRoute(detail.current)
    return collaborationPageRoute(location)
  }, [location, personalIssueId])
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
    <CollaborationPageNavigation.Provider value={openPage}>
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
          <PageRoute.Provider value={contentRoute}>{sidebar}</PageRoute.Provider>
          <PersonalDetail.Provider value={detail}>
            <Activity mode={creatingInPane ? 'hidden' : 'visible'}>{main}</Activity>
            {editor && (
              <div
                className={creatingInPane ? 'collaboration-platform-main' : 'contents'}
                role={creatingInPane ? 'main' : undefined}
              >
                {editor}
              </div>
            )}
          </PersonalDetail.Provider>
        </DesktopWorkbenchSplitLayout>
      </CollaborationSidebarControlContext.Provider>
    </CollaborationPageNavigation.Provider>
  )
}
