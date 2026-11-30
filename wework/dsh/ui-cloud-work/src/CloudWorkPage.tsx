import { createCloudWorkSource } from './cloudWorkSource'
import { DesktopCollapsedSidebarToggle } from '@/components/layout/DesktopCollapsedSidebarToggle'
import { DesktopSidebar } from '@/components/layout/DesktopSidebar'
import { MobileDrawer } from '@/components/layout/MobileDrawer'
import { useCreatePermanentWorktree } from '@/components/layout/useCreatePermanentWorktree'
import { useDesktopSidebarCollapsed } from '@/components/layout/useDesktopSidebarCollapsed'
import { WorkbenchSearchDialog } from '@/components/layout/WorkbenchSearchDialog'
import { requestProjectCreateMode } from '@/components/layout/workbenchShellEvents'
import { DeviceSection } from '@/components/settings/DeviceSection'
import { createSettingsDeviceCollection } from '@/components/settings/settingsDeviceCollection'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/features/auth/useAuth'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useIsMobile } from '@/hooks/useIsMobile'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import type { RuntimeProjectWork } from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Cloud, FolderGit2, Menu, Monitor, Plus, Settings } from 'lucide-react'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'

function getCloudProjectWorkspace(
  projectWork: RuntimeProjectWork,
  cloudDeviceIds: ReadonlySet<string>
) {
  return (
    projectWork.deviceWorkspaces.find(
      workspace => cloudDeviceIds.has(workspace.deviceId) && workspace.available
    ) ??
    projectWork.deviceWorkspaces.find(workspace => cloudDeviceIds.has(workspace.deviceId)) ??
    null
  )
}

export function CloudWorkPage() {
  const { t } = useTranslation('common')
  const { logout } = useAuth()
  const isMobile = useIsMobile()
  const isDesktop = isElectronRuntime()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const { sidebarCollapsed, setSidebarCollapsed } = useDesktopSidebarCollapsed()
  const {
    state,
    services,
    cloudWorkStatus,
    selectProject,
    startNewChat,
    startStandaloneChat,
    startNewProjectChat,
    openRuntimeTask,
    renameRuntimeTask,
    archiveRuntimeTask,
    archiveProjectConversations,
    archiveProjectsConversations,
    archiveChatConversations,
    selectStandaloneDevice,
    openStandaloneWorkspace,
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
    setRuntimeProjectPinned,
    setRuntimeProjectAppearance,
    getDeviceHomeDirectory,
    getProjectWorkspaceRoot,
    listDeviceDirectories,
    createDeviceDirectory,
    cloneGitRepository,
  } = useWorkbench()
  const createPermanentWorktree = useCreatePermanentWorktree(
    services?.runtimeWorkApi,
    openStandaloneWorkspace
  )

  const inventoryInput = {
    devices: state.devices,
    projects: state.runtimeWork?.projects,
    refresh: refreshDevices,
  }
  const [reader, setReader] = useState(() => ({
    userId: state.user?.id,
    api: services?.deviceApi,
    inventory: createCloudWorkSource(inventoryInput),
  }))
  let inventory = reader.inventory
  if (reader.userId !== state.user?.id || reader.api !== services?.deviceApi) {
    inventory = createCloudWorkSource(inventoryInput)
    setReader({ userId: state.user?.id, api: services?.deviceApi, inventory })
  }
  const subscribe = useCallback(
    (listener: () => void) =>
      inventory.subscribe(listener, {
        devices: state.devices,
        projects: state.runtimeWork?.projects,
        refresh: refreshDevices,
      }),
    [inventory, state.devices, state.runtimeWork?.projects, refreshDevices]
  )
  const cloudConnection = useOptionalCloudConnection()
  const computerCollection = useMemo(
    () => createSettingsDeviceCollection(cloudConnection),
    [cloudConnection]
  )
  const computerSnapshot = useSyncExternalStore(
    computerCollection.subscribe,
    computerCollection.getSnapshot,
    computerCollection.getServerSnapshot
  )
  // Task inventory omits App registrations that do not allow remote task access.
  const registeredComputers = (computerSnapshot.data ?? []).flatMap(device => {
    if (device.device_type === 'local') return [device]
    if (device.device_type === 'app' && device.execution_target_id) {
      return [{ ...device, device_id: device.execution_target_id }]
    }
    return []
  })
  const currentRuntimeInstanceId = isDesktop
    ? state.devices.find(device => device.device_type === 'local')?.runtime_instance_id
    : null
  const { cloudDevices, cloudDeviceIds, cloudProjects } = useSyncExternalStore(
    subscribe,
    inventory.getSnapshot
  )

  const handleSelectProject = (projectId: number) => {
    navigateTo('/')
    selectProject(projectId)
  }
  const handleNewChat = () => {
    navigateTo('/')
    startNewChat()
  }
  const handleStartStandaloneChat = () => {
    navigateTo('/')
    startStandaloneChat()
  }
  const handleStartNewProjectChat = (projectId: number) => {
    navigateTo('/')
    startNewProjectChat(projectId)
  }
  const handleOpenRuntimeTask = async (address: Parameters<typeof openRuntimeTask>[0]) => {
    navigateTo('/')
    await openRuntimeTask(address)
  }
  const handleCreateCloudProject = () => {
    navigateTo('/')
    requestProjectCreateMode('git')
  }
  const handleAddDevice = () => {
    navigateTo('/settings/connections?addDevice=1')
  }

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-background text-text-primary">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isMobile && isDesktop && (
          <DesktopCollapsedSidebarToggle
            collapsed={sidebarCollapsed}
            onToggle={() => setSidebarCollapsed(false)}
          />
        )}
        {!isMobile && (
          <DesktopSidebar
            user={state.user}
            projects={state.projects}
            devices={state.devices}
            runtimeWork={state.runtimeWork}
            currentRuntimeTask={state.currentRuntimeTask}
            cloudWorkStatus={cloudWorkStatus}
            standaloneDeviceId={state.standaloneDeviceId}
            standaloneWorkspacePath={state.standaloneWorkspacePath}
            preferredDeviceId={
              state.standaloneDeviceId ?? state.user?.preferences?.default_execution_target
            }
            activeItem="cloud-work"
            collapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed(!sidebarCollapsed)}
            onNewChat={handleNewChat}
            onOpenStandIn={isDesktop ? () => navigateTo('/stand-in') : undefined}
            onStartStandaloneChat={handleStartStandaloneChat}
            onOpenSearch={() => setSearchOpen(true)}
            onSelectProject={handleSelectProject}
            onStartNewProjectChat={handleStartNewProjectChat}
            onOpenRuntimeTask={handleOpenRuntimeTask}
            onRenameRuntimeTask={renameRuntimeTask}
            onArchiveRuntimeTask={archiveRuntimeTask}
            onArchiveProjectConversations={archiveProjectConversations}
            onArchiveProjectsConversations={archiveProjectsConversations}
            onArchiveChatConversations={archiveChatConversations}
            onOpenStandaloneWorkspace={openStandaloneWorkspace}
            onCreatePermanentWorktree={
              services?.runtimeWorkApi ? createPermanentWorktree : undefined
            }
            onSelectStandaloneDevice={selectStandaloneDevice}
            onRefreshDevices={refreshDevices}
            onUpdateProjectName={updateProjectName}
            onRemoveProject={removeProject}
            onSetRuntimeProjectPinned={setRuntimeProjectPinned}
            onSetRuntimeProjectAppearance={setRuntimeProjectAppearance}
            onGetDeviceHomeDirectory={getDeviceHomeDirectory}
            onListDeviceDirectories={listDeviceDirectories}
            onCreateDeviceDirectory={createDeviceDirectory}
            onCloneGitRepository={cloneGitRepository}
            onOpenSettings={options =>
              navigateTo(options?.settingsPage ? `/settings/${options.settingsPage}` : '/settings')
            }
            onLogout={logout}
          />
        )}
        {isMobile && (
          <>
            <header className="pointer-events-none absolute left-5 top-[max(8px,env(safe-area-inset-top))] z-chrome flex h-11 items-center">
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="open-mobile-drawer-button"
                onClick={() => setDrawerOpen(true)}
                className="pointer-events-auto flex h-11 min-w-[44px] items-center justify-center rounded-lg bg-surface text-text-primary transition-colors hover:bg-muted"
                aria-label={t('workbench.open_menu', '打开菜单')}
              >
                <Menu className="h-5 w-5" />
              </ControlButton>
            </header>
            <MobileDrawer
              open={drawerOpen}
              user={state.user}
              devices={state.devices}
              projects={state.projects}
              runtimeWork={state.runtimeWork}
              currentProjectId={state.currentProject?.id}
              currentRuntimeTask={state.currentRuntimeTask}
              activeItem="cloud-work"
              onClose={() => setDrawerOpen(false)}
              onNewChat={handleNewChat}
              onStartStandaloneChat={handleStartStandaloneChat}
              onOpenSettings={() => navigateTo('/settings')}
              onSelectProject={handleSelectProject}
              onOpenRuntimeTask={handleOpenRuntimeTask}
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

        <main
          data-testid="cloud-work-page"
          className="min-w-0 flex-1 overflow-y-auto bg-background"
        >
          <div className="mx-auto w-full max-w-5xl px-5 pb-14 pt-8 md:px-8">
            <header className="flex items-center justify-between gap-4">
              <div>
                <h1 className="text-heading-md font-medium text-text-primary">
                  {t('workbench.cloud_work_title', '云端工作')}
                </h1>
                <p className="mt-1 text-sm text-text-secondary">
                  {t('workbench.cloud_work_page_description', '查看云端设备资源状态并进入云端项目')}
                </p>
              </div>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="cloud-work-settings-button"
                onClick={() => navigateTo('/settings/connections')}
                className="flex h-8 items-center gap-1.5 rounded-lg px-3 text-sm text-text-secondary hover:bg-muted hover:text-text-primary"
              >
                <Settings className="h-4 w-4" />
                {t('workbench.cloud_work_connection_settings', '连接设置')}
              </ControlButton>
            </header>

            <div className="mt-8 space-y-10">
              <section data-testid="cloud-work-devices-section">
                <div className="mb-3 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-2">
                    <Cloud className="h-4 w-4 text-text-secondary" />
                    <h2 className="text-base font-medium text-text-primary">
                      {t('workbench.cloud_work_devices', '设备')}
                    </h2>
                  </div>
                  <ControlButton
                    variant="primary"
                    size="sm"
                    type="button"
                    data-testid="cloud-work-add-device-button"
                    onClick={handleAddDevice}
                  >
                    <Plus className="h-4 w-4" />
                    {t('workbench.cloud_work_add_device', '添加设备')}
                  </ControlButton>
                </div>
                {isDesktop && (
                  <div
                    data-testid="cloud-work-local-device-guidance"
                    className="mb-4 flex flex-col items-start gap-2 md:flex-row md:items-center md:gap-3"
                  >
                    <p className="min-w-0 text-sm text-text-secondary md:flex-1">
                      {t('workbench.cloud_work_local_device_guidance')}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      data-testid="cloud-work-local-version-button"
                      onClick={() => navigateTo('/settings/about')}
                    >
                      {t('workbench.cloud_work_local_version')}
                    </Button>
                  </div>
                )}
                {cloudConnection.isConnected &&
                  computerSnapshot.status !== 'error' &&
                  registeredComputers.length === 0 && (
                    <p role="status" className="mb-4 text-sm text-text-secondary">
                      {t(
                        computerSnapshot.data === undefined
                          ? 'workbench.cloud_work_computers_loading'
                          : 'workbench.cloud_work_computers_empty'
                      )}
                    </p>
                  )}
                {computerSnapshot.status === 'error' && (
                  <div role="alert" className="mb-4 flex items-center justify-between gap-2">
                    <p className="text-sm text-destructive">
                      {t('workbench.cloud_work_computers_load_failed')}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      data-testid="cloud-work-computers-retry"
                      onClick={() => void computerCollection.reload()}
                    >
                      {t('workbench.retry')}
                    </Button>
                  </div>
                )}
                {registeredComputers.length > 0 && (
                  <div className="mb-4">
                    <DeviceSection
                      key={cloudConnection.serviceKey}
                      title={t('workbench.cloud_work_registered_computers')}
                      devices={registeredComputers}
                      currentRuntimeInstanceId={currentRuntimeInstanceId}
                      onChanged={computerCollection.reload}
                      icon={Monitor}
                    />
                  </div>
                )}
                {cloudDevices.length > 0 ? (
                  <DeviceSection
                    title={t('workbench.cloud_work_available_devices', '云端与远程设备')}
                    devices={cloudDevices}
                    onChanged={refreshDevices}
                    icon={Cloud}
                  />
                ) : (
                  <div
                    data-testid="cloud-work-devices-empty"
                    className="rounded-xl border border-border px-4 py-8 text-center text-sm text-text-secondary"
                  >
                    {t('workbench.cloud_work_no_devices', '还没有可用的云端设备')}
                  </div>
                )}
              </section>

              <section data-testid="cloud-work-projects-section">
                <div className="mb-3 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-2">
                    <FolderGit2 className="h-4 w-4 text-text-secondary" />
                    <h2 className="text-base font-medium text-text-primary">
                      {t('workbench.cloud_work_projects', '云端项目')}
                    </h2>
                  </div>
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="cloud-work-create-project-button"
                    onClick={handleCreateCloudProject}
                    disabled={cloudDevices.length === 0}
                    className="flex h-8 items-center gap-1.5 rounded-lg px-3 text-sm text-text-secondary hover:bg-muted hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Plus className="h-4 w-4" />
                    {t('workbench.cloud_work_create_project', '新建项目')}
                  </ControlButton>
                </div>
                {cloudProjects.length > 0 ? (
                  <div className="space-y-1">
                    {cloudProjects.map(projectWork => {
                      const workspace = getCloudProjectWorkspace(projectWork, cloudDeviceIds)
                      const device = workspace
                        ? cloudDevices.find(item => item.device_id === workspace.deviceId)
                        : null
                      const projectId = runtimeProjectUiId(projectWork.project)
                      return (
                        <ControlButton
                          variant="unstyled"
                          key={`${projectWork.project.stateDeviceId ?? ''}:${projectWork.project.key}`}
                          type="button"
                          data-testid={`cloud-work-project-${projectId}`}
                          onClick={() => handleSelectProject(projectId)}
                          className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-muted focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-blue-500"
                        >
                          <FolderGit2 className="h-4 w-4 shrink-0 text-text-secondary" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-text-primary">
                              {projectWork.project.name}
                            </span>
                            <span className="block truncate text-xs text-text-secondary">
                              {[device?.name || workspace?.deviceName, workspace?.workspacePath]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </span>
                          <span className="shrink-0 text-xs text-text-muted">
                            {workspace?.available
                              ? t('workbench.cloud_work_project_available', '可用')
                              : t('workbench.cloud_work_project_unavailable', '不可用')}
                          </span>
                        </ControlButton>
                      )
                    })}
                  </div>
                ) : (
                  <div
                    data-testid="cloud-work-projects-empty"
                    className="rounded-xl border border-border px-4 py-8 text-center text-sm text-text-secondary"
                  >
                    {t('workbench.cloud_work_no_projects', '还没有云端项目')}
                  </div>
                )}
              </section>
            </div>
          </div>
        </main>

        <WorkbenchSearchDialog
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          onSearchRuntimeWork={searchRuntimeWork}
          onOpenRuntimeTask={handleOpenRuntimeTask}
        />
      </div>
    </div>
  )
}
