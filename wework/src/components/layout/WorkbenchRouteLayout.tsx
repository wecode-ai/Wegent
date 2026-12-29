import { DesktopCollapsedSidebarToggle } from '@/components/layout/DesktopCollapsedSidebarToggle'
import { DesktopWindowControls } from './DesktopWindowControls'
import { DesktopSidebar } from '@/components/layout/DesktopSidebar'
import { MobileDrawer } from '@/components/layout/MobileDrawer'
import { useDesktopSidebarCollapsed } from '@/components/layout/useDesktopSidebarCollapsed'
import { WorkbenchSearchDialog } from '@/components/layout/WorkbenchSearchDialog'
import { ConnectionsSettingsPage } from '@/components/settings/ConnectionsSettingsPage'
import { MobileSettingsPage } from '@/components/settings/MobileSettingsPage'
import { useAuth } from '@/features/auth/useAuth'
import { openPrimaryWorkspaceView } from '@/features/workspace-tabs/workspaceDisplayTabs'
import { useWorkspaceTabsReader } from '@/features/workspace-tabs/workspaceTabsContextValue'
import {
  ActiveTaskNavigationContext,
  type TaskNavigation,
} from '@/features/workbench/workbenchContexts'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { Menu } from 'lucide-react'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useIsMobile } from '@/hooks/useIsMobile'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import type { RuntimeTaskAddress } from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useContext, useState, type ComponentProps, type ReactNode } from 'react'

interface WorkbenchRouteLayoutProps {
  activeItem?: ComponentProps<typeof MobileDrawer>['activeItem']
  mobileMenuTestId?: string
  showSidebarToggle?: boolean
  children?:
    | ReactNode
    | ((chrome: { sidebarCollapsed: boolean; topBarLeftActions?: ReactNode }) => ReactNode)
  onOpenStandIn?(): void
  onOpenSettings?: ComponentProps<typeof DesktopSidebar>['onOpenSettings']
  projectActions?: Pick<
    ComponentProps<typeof DesktopSidebar>,
    'onCreatePermanentWorktree' | 'onSetRuntimeProjectPinned' | 'onSetRuntimeProjectAppearance'
  >
  onOpenRuntimeTask(address: RuntimeTaskAddress): Promise<void>
}

export function WorkbenchRouteLayout(props: WorkbenchRouteLayoutProps) {
  const sidebar = useDesktopSidebarCollapsed()
  return <RouteLayout {...props} {...sidebar} />
}

export function WorkspaceAppSidebarContent({ onCollapse }: { onCollapse: () => void }) {
  const readTabs = useWorkspaceTabsReader()
  const navigation = useContext(ActiveTaskNavigationContext)
  const openTask = () => {
    if (!readTabs || !navigation) throw new Error('Missing workspace navigation')
    openPrimaryWorkspaceView(readTabs(), 'task')
    if (!navigation.current) throw new Error('Task view did not mount')
    return navigation.current
  }
  return (
    <RouteLayout
      sidebarCollapsed={false}
      setSidebarCollapsed={onCollapse}
      onResizeCollapse={onCollapse}
      openTask={openTask}
      onOpenSettings={options =>
        navigateTo(options?.settingsPage ? `/settings/${options.settingsPage}` : '/settings')
      }
      onOpenRuntimeTask={address => openTask().openRuntimeTask(address)}
    />
  )
}

function RouteLayout({
  activeItem,
  mobileMenuTestId = 'open-mobile-drawer-button',
  showSidebarToggle = true,
  children,
  onOpenStandIn,
  onOpenSettings,
  projectActions,
  onOpenRuntimeTask,
  sidebarCollapsed,
  setSidebarCollapsed,
  onResizeCollapse,
  openTask,
}: WorkbenchRouteLayoutProps &
  ReturnType<typeof useDesktopSidebarCollapsed> & {
    onResizeCollapse?(): void
    openTask?(): TaskNavigation
  }) {
  const { t } = useTranslation('common')
  const { logout } = useAuth()
  const isMobile = useIsMobile()
  const isDesktop = isElectronRuntime()
  const workbench = useWorkbench()
  const {
    state,
    cloudWorkStatus,
    renameRuntimeTask,
    archiveRuntimeTask,
    archiveProjectConversations,
    archiveProjectsConversations,
    archiveChatConversations,
    refreshDevices,
    createProject,
    createGitWorkspaceProject,
    prepareDeviceWorkspace,
    deleteDeviceWorkspace,
    searchRuntimeWork,
    listGitRepositories,
    listGitBranches,
    updateProjectName,
    removeProject,
    setRuntimeTaskPinned,
    getDeviceHomeDirectory,
    getProjectWorkspaceRoot,
    listDeviceDirectories,
    createDeviceDirectory,
    cloneGitRepository,
  } = workbench
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const enterTask =
    openTask ??
    (() => {
      navigateTo('/')
      return workbench
    })
  const handleSelectProject = (projectId: number) => {
    navigateTo('/')
    workbench.selectProject(projectId)
  }
  const handleNewChat = () => enterTask().startNewChat()
  const handleStandaloneChat = (deviceId?: string) => enterTask().startStandaloneChat(deviceId)

  const openSettings: ComponentProps<typeof DesktopSidebar>['onOpenSettings'] =
    onOpenSettings ??
    (options => {
      if (options?.settingsPage && activeItem !== 'automation')
        navigateTo(`/settings/${options.settingsPage}`)
      else setSettingsOpen(true)
    })

  if (settingsOpen) {
    const SettingsPage = isMobile ? MobileSettingsPage : ConnectionsSettingsPage
    return <SettingsPage onBack={() => setSettingsOpen(false)} />
  }

  return (
    <>
      {!isMobile ? (
        <DesktopSidebar
          user={state.user}
          projects={state.projects}
          devices={state.devices}
          registeredDeviceNames={state.registeredDeviceNames}
          runtimeWork={state.runtimeWork}
          currentRuntimeTask={state.currentRuntimeTask}
          cloudWorkStatus={cloudWorkStatus}
          standaloneDeviceId={state.standaloneDeviceId}
          standaloneWorkspacePath={state.standaloneWorkspacePath}
          preferredDeviceId={
            state.standaloneDeviceId ?? state.user?.preferences?.default_execution_target
          }
          activeItem={activeItem ?? 'app'}
          collapsed={sidebarCollapsed}
          onResizeCollapse={onResizeCollapse}
          onToggleSidebar={
            showSidebarToggle ? () => setSidebarCollapsed(!sidebarCollapsed) : undefined
          }
          onNewChat={handleNewChat}
          onOpenStandIn={onOpenStandIn}
          onStartStandaloneChat={handleStandaloneChat}
          onOpenSearch={() => setSearchOpen(true)}
          onStartNewProjectChat={projectId => enterTask().startNewProjectChat(projectId, state)}
          onOpenRuntimeTask={onOpenRuntimeTask}
          onRenameRuntimeTask={renameRuntimeTask}
          onArchiveRuntimeTask={archiveRuntimeTask}
          onArchiveProjectConversations={archiveProjectConversations}
          onArchiveProjectsConversations={archiveProjectsConversations}
          onArchiveChatConversations={archiveChatConversations}
          onOpenStandaloneWorkspace={(...args) =>
            (openTask?.() ?? workbench).openStandaloneWorkspace(...args)
          }
          onSelectStandaloneDevice={deviceId =>
            (openTask?.() ?? workbench).selectStandaloneDevice(deviceId)
          }
          onRefreshDevices={refreshDevices}
          onUpdateProjectName={updateProjectName}
          onRemoveProject={removeProject}
          {...projectActions}
          onSetRuntimeTaskPinned={activeItem === 'automation' ? setRuntimeTaskPinned : undefined}
          onGetDeviceHomeDirectory={getDeviceHomeDirectory}
          onListDeviceDirectories={listDeviceDirectories}
          onCreateDeviceDirectory={createDeviceDirectory}
          onCloneGitRepository={cloneGitRepository}
          onOpenSettings={openSettings}
          onLogout={logout}
        />
      ) : (
        <>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={mobileMenuTestId}
            onClick={() => setDrawerOpen(true)}
            className="absolute left-4 top-[max(8px,env(safe-area-inset-top))] z-chrome flex h-11 min-w-11 items-center justify-center rounded-lg bg-surface"
            aria-label={t('workbench.open_menu', '打开菜单')}
          >
            <Menu className="h-5 w-5" />
          </ControlButton>
          <MobileDrawer
            open={drawerOpen}
            user={state.user}
            devices={state.devices}
            projects={state.projects}
            runtimeWork={state.runtimeWork}
            currentProjectId={state.currentProject?.id}
            currentRuntimeTask={state.currentRuntimeTask}
            activeItem={activeItem}
            onClose={() => setDrawerOpen(false)}
            onNewChat={handleNewChat}
            onStartStandaloneChat={handleStandaloneChat}
            onOpenSettings={openSettings}
            onSelectProject={handleSelectProject}
            onOpenRuntimeTask={onOpenRuntimeTask}
            onCreateProject={createProject}
            onCreateGitWorkspaceProject={createGitWorkspaceProject}
            onPrepareDeviceWorkspace={prepareDeviceWorkspace}
            onDeleteDeviceWorkspace={deleteDeviceWorkspace}
            onListGitRepositories={listGitRepositories}
            onListGitBranches={listGitBranches}
            onUpdateProjectName={updateProjectName}
            onRemoveProject={removeProject}
            onGetDeviceHomeDirectory={getDeviceHomeDirectory}
            onGetProjectWorkspaceRoot={getProjectWorkspaceRoot}
            onListDeviceDirectories={listDeviceDirectories}
            onCreateDeviceDirectory={createDeviceDirectory}
          />
        </>
      )}

      {children != null && (
        <div className="relative flex min-w-0 flex-1 overflow-hidden">
          {showSidebarToggle && !isMobile && isDesktop && (
            <DesktopCollapsedSidebarToggle
              collapsed={sidebarCollapsed}
              onToggle={() => setSidebarCollapsed(false)}
            />
          )}
          {typeof children === 'function'
            ? children({
                sidebarCollapsed: sidebarCollapsed && !isMobile,
                topBarLeftActions:
                  !isMobile && !isDesktop ? (
                    <DesktopWindowControls
                      sidebarCollapsed={sidebarCollapsed}
                      onToggleSidebar={() => setSidebarCollapsed(!sidebarCollapsed)}
                      onNewChat={sidebarCollapsed ? handleNewChat : undefined}
                    />
                  ) : undefined,
              })
            : children}
        </div>
      )}
      <WorkbenchSearchDialog
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSearchRuntimeWork={searchRuntimeWork}
        onOpenRuntimeTask={onOpenRuntimeTask}
      />
    </>
  )
}
