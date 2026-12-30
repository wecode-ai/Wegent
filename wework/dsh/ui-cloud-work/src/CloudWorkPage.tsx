import { useProjectDeviceFilter } from '@/features/cloud-devices/useProjectDeviceVisibility'
import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { useCreatePermanentWorktree } from '@/components/layout/useCreatePermanentWorktree'
import { requestProjectCreateMode } from '@/components/layout/workbenchShellEvents'
import { cloudDeviceScope } from './cloudDeviceNavigation'
import { CloudWorkDevices } from './CloudWorkDevices'
import { CloudWorkPagination } from './CloudWorkPagination'
import { pageFor } from './cloudWorkInventory'
import { DeviceAssistantControls } from './DeviceAssistantControls'
import { createSettingsDeviceCollection } from './settingsDeviceCollection'
import { Button } from '@/components/ui/button'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import type { DeviceInfo, RuntimeProjectWork } from '@/types/api'
import type { DeviceInfo as ManagedDeviceInfo } from '@/types/devices'
import { ChevronRight, Cloud, Server, Folder, FolderGit2, Info, Plus, Settings } from 'lucide-react'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'

function deviceInventory(devices: DeviceInfo[]) {
  const cloudDevices = devices.flatMap(device => {
    if (device.device_type !== 'cloud' && device.device_type !== 'remote') return []
    const managed: ManagedDeviceInfo = {
      ...device,
      device_type: device.device_type,
      bind_shell: device.bind_shell === 'openclaw' ? 'openclaw' : 'claudecode',
    }
    return [managed]
  })
  const cloudById = new Map(cloudDevices.map(device => [device.device_id, device]))
  return { cloudDevices, cloudById }
}

function projectInventory(
  cloudById: ReadonlyMap<string, ManagedDeviceInfo>,
  projects: RuntimeProjectWork[] | undefined,
  filter: ReturnType<typeof useProjectDeviceFilter>
) {
  return (projects ?? []).filter(project => {
    if (filter && !filter.visible(project)) return false
    const stateDeviceId = project.project.stateDeviceId
    return (
      (stateDeviceId ? cloudById.has(stateDeviceId) : false) ||
      project.deviceWorkspaces.some(workspace => cloudById.has(workspace.deviceId))
    )
  })
}

function getCloudProjectWorkspace(
  projectWork: RuntimeProjectWork,
  cloudById: ReadonlyMap<string, ManagedDeviceInfo>
) {
  return (
    projectWork.deviceWorkspaces.find(
      workspace => cloudById.has(workspace.deviceId) && workspace.available
    ) ??
    projectWork.deviceWorkspaces.find(workspace => cloudById.has(workspace.deviceId)) ??
    null
  )
}

function LoadError({
  message,
  testId,
  retry,
}: {
  message: string
  testId: string
  retry: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <div role="alert" className="flex items-center justify-between gap-2">
      <p className="text-sm text-destructive">{message}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid={testId}
        onClick={() => retry()}
      >
        {t('workbench.retry')}
      </Button>
    </div>
  )
}

export function CloudWorkPage({ active = true }: { active?: boolean } = {}) {
  const { t } = useTranslation('common')
  const isDesktop = isElectronRuntime()
  const {
    state,
    cloudWorkStatus,
    services,
    selectProject,
    openRuntimeTask,
    openStandaloneWorkspace,
    refreshDevices,
    refreshWorkLists,
    setRuntimeProjectPinned,
    setRuntimeProjectAppearance,
  } = useWorkbench()
  const createPermanentWorktree = useCreatePermanentWorktree(
    services?.runtimeWorkApi,
    openStandaloneWorkspace
  )

  const { devices, runtimeWork } = state
  const filter = useProjectDeviceFilter(devices)
  const projects = runtimeWork?.projects
  const { cloudDevices, cloudById } = useMemo(() => deviceInventory(devices), [devices])
  const cloudProjects = useMemo(
    () => projectInventory(cloudById, projects, filter),
    [cloudById, projects, filter]
  )
  const cloudConnection = useOptionalCloudConnection()
  const deviceCheck = cloudWorkStatus.deviceInventory
  const deviceStatus =
    deviceCheck === 'unavailable'
      ? 'error'
      : cloudConnection.isConnected && (deviceCheck === 'idle' || deviceCheck === 'syncing')
        ? 'loading'
        : 'ready'
  const loadingDevices = deviceStatus === 'loading' && cloudDevices.length === 0
  const refreshCloudDevices = useCallback(async () => {
    try {
      await refreshDevices({ cloudOnly: true })
    } catch (error) {
      console.warn('[Wework] Failed to refresh cloud devices.', error)
    }
  }, [refreshDevices])
  const computerCollection = useMemo(
    () => createSettingsDeviceCollection(cloudConnection),
    [cloudConnection]
  )
  const subscribeToDevices = useCallback(
    (listener: () => void) => {
      const unsubscribe = computerCollection.subscribe(listener)
      // Read cloud presence when the device page opens, even if an online event was missed.
      if (cloudConnection.isConnected) void refreshCloudDevices()
      return unsubscribe
    },
    [cloudConnection.isConnected, computerCollection, refreshCloudDevices]
  )
  const computerSnapshot = useSyncExternalStore(
    subscribeToDevices,
    computerCollection.getSnapshot,
    computerCollection.getServerSnapshot
  )
  const computerStatus = !cloudConnection.isConnected
    ? 'ready'
    : computerSnapshot.status === 'idle'
      ? 'loading'
      : computerSnapshot.status
  const loadingComputers = computerStatus === 'loading' && computerSnapshot.data === undefined
  const currentRuntimeInstanceId = useMemo(
    () =>
      isDesktop
        ? devices.find(device => device.device_type === 'local')?.runtime_instance_id
        : null,
    [devices, isDesktop]
  )
  const projectCheck = cloudWorkStatus.checks.runtimeWork
  const projectsFailed = projectCheck === 'unavailable'
  const loadingProjects =
    cloudConnection.isConnected && (projectCheck === 'syncing' || projectCheck === 'idle')
  const [projectPage, setProjectPage] = useState(0)
  const { rows, page, pages } = pageFor(projectPage, cloudProjects)
  if (page !== projectPage) setProjectPage(page)

  const handleSelectProject = (projectId: number) => {
    navigateTo('/')
    selectProject(projectId)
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
        <WorkbenchRouteLayout
          activeItem="cloud-work"
          mobileMenuTestId="open-mobile-drawer-button"
          onOpenSettings={options =>
            navigateTo(options?.settingsPage ? `/settings/${options.settingsPage}` : '/settings')
          }
          onOpenRuntimeTask={handleOpenRuntimeTask}
          projectActions={{
            onCreatePermanentWorktree: services?.runtimeWorkApi
              ? createPermanentWorktree
              : undefined,
            onSetRuntimeProjectPinned: setRuntimeProjectPinned,
            onSetRuntimeProjectAppearance: setRuntimeProjectAppearance,
          }}
        >
          <main
            data-testid="cloud-work-page"
            className="min-w-0 flex-1 overflow-y-auto bg-background [scrollbar-gutter:stable]"
          >
            <div className="mx-auto w-full max-w-5xl px-4 pb-12 pt-6 md:px-8 md:pt-8">
              <header className="flex flex-wrap items-center gap-2">
                <h1 className="mr-auto text-heading-md font-medium">
                  {t('workbench.cloud_work_title')}
                </h1>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  data-testid="cloud-work-settings-button"
                  onClick={() => navigateTo('/settings/connections')}
                  className="text-text-secondary"
                >
                  <Settings aria-hidden />
                  {t('workbench.cloud_work_connection_settings')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  data-testid="cloud-work-add-device-button"
                  onClick={handleAddDevice}
                >
                  <Plus aria-hidden />
                  {t('workbench.cloud_work_add_device')}
                </Button>
              </header>

              <section data-testid="cloud-work-devices-section" className="mt-5 space-y-4">
                <CloudWorkDevices
                  key={`${cloudConnection.apiBaseUrl}:${cloudConnection.user?.id}`}
                  renderAssistant={locate =>
                    services?.personalAssistantAccountApi && cloudConnection.user ? (
                      <DeviceAssistantControls
                        services={services}
                        userId={Number(cloudConnection.user.id)}
                        backendUrl={cloudConnection.apiBaseUrl ?? ''}
                        devices={devices}
                        locate={locate}
                      />
                    ) : null
                  }
                  navigationScope={active ? cloudDeviceScope(cloudConnection) : undefined}
                  cloud={cloudDevices}
                  registrations={computerSnapshot.data}
                  currentInstance={currentRuntimeInstanceId}
                  deviceStatus={deviceStatus}
                  computerStatus={computerStatus}
                  onComputerChanged={async deletedId => {
                    if (deletedId === undefined) {
                      await Promise.all([computerCollection.reload(), refreshCloudDevices()])
                    } else {
                      computerCollection.removeRegistration(deletedId)
                      await refreshCloudDevices()
                    }
                  }}
                  onDeviceChanged={refreshCloudDevices}
                />
                {loadingComputers && (
                  <p role="status" className="text-sm text-text-secondary">
                    {t('workbench.cloud_work_computers_loading')}
                  </p>
                )}
                {loadingDevices && (
                  <p
                    role="status"
                    data-testid="cloud-work-devices-loading"
                    className="text-sm text-text-secondary"
                  >
                    {t('workbench.cloud_work_devices_loading')}
                  </p>
                )}
                {computerSnapshot.status === 'error' && (
                  <LoadError
                    message={t('workbench.cloud_work_computers_load_failed')}
                    testId="cloud-work-computers-retry"
                    retry={computerCollection.reload}
                  />
                )}
                {deviceCheck === 'unavailable' && (
                  <LoadError
                    message={t('workbench.cloud_work_devices_load_failed')}
                    testId="cloud-work-devices-retry"
                    retry={refreshCloudDevices}
                  />
                )}
              </section>

              <section data-testid="cloud-work-projects-section" className="mt-6">
                <div className="mb-3 flex items-center gap-2">
                  <h2 className="text-base font-medium">{t('workbench.cloud_work_projects')}</h2>
                  <span className="text-sm tabular-nums text-text-secondary">
                    {cloudProjects.length}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    data-testid="cloud-work-create-project-button"
                    onClick={handleCreateCloudProject}
                    disabled={cloudDevices.length === 0}
                    className="ml-auto"
                  >
                    <Plus aria-hidden />
                    {t('workbench.cloud_work_create_project')}
                  </Button>
                </div>
                {projectsFailed && (
                  <LoadError
                    message={t('workbench.cloud_work_projects_load_failed')}
                    testId="cloud-work-projects-retry"
                    retry={() => {
                      void refreshWorkLists({ refreshDevices: false }).catch(error => {
                        console.warn('[Wework] Failed to refresh cloud projects.', error)
                      })
                    }}
                  />
                )}
                {cloudProjects.length > 0 ? (
                  <>
                    <div className="divide-y divide-border">
                      {rows.map(projectWork => {
                        const workspace = getCloudProjectWorkspace(projectWork, cloudById)
                        const device = workspace ? cloudById.get(workspace.deviceId) : null
                        const projectId = runtimeProjectUiId(projectWork.project)
                        const hostName = device?.name || workspace?.deviceName
                        const HostIcon = device?.device_type === 'remote' ? Server : Cloud
                        return (
                          <Button
                            variant="unstyled"
                            key={`${projectWork.project.stateDeviceId ?? ''}:${projectWork.project.key}`}
                            type="button"
                            data-testid={'cloud-work-project-' + projectId}
                            onClick={() => handleSelectProject(projectId)}
                            className="flex min-h-12 w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-muted"
                          >
                            <Folder
                              aria-hidden
                              className="size-7 shrink-0 fill-focus/20 text-focus/80"
                              strokeWidth={1.5}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-2">
                                <span className="truncate text-sm font-medium">
                                  {projectWork.project.name}
                                </span>
                                {device?.cloud_upgrade_reminder && (
                                  <span className="shrink-0 text-xs text-focus">
                                    {t('workbench.connection_update_available')}
                                  </span>
                                )}
                              </span>
                              <span className="block truncate text-xs text-text-secondary">
                                {workspace?.workspacePath}
                              </span>
                            </span>
                            {hostName && (
                              <span className="hidden max-w-[30%] items-center gap-2 text-xs text-text-secondary md:flex">
                                <HostIcon className="size-4 shrink-0" aria-hidden />
                                <span className="truncate">{hostName}</span>
                              </span>
                            )}
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-text-secondary">
                              <span
                                aria-hidden
                                className={
                                  workspace?.available
                                    ? 'size-1.5 rounded-full bg-success'
                                    : 'size-1.5 rounded-full bg-text-muted'
                                }
                              />
                              {t(
                                workspace?.available
                                  ? 'workbench.cloud_work_project_available'
                                  : 'workbench.cloud_work_project_unavailable'
                              )}
                            </span>
                            <ChevronRight className="size-4 shrink-0 text-text-muted" aria-hidden />
                          </Button>
                        )
                      })}
                    </div>
                    <CloudWorkPagination
                      page={page}
                      pages={pages}
                      testId="cloud-work-projects"
                      openPage={setProjectPage}
                    />
                  </>
                ) : projectsFailed || deviceCheck === 'unavailable' ? null : loadingProjects ||
                  loadingDevices ? (
                  <p
                    role="status"
                    data-testid="cloud-work-projects-loading"
                    className="text-sm text-text-secondary"
                  >
                    {t('workbench.cloud_work_projects_loading')}
                  </p>
                ) : (
                  <div
                    data-testid="cloud-work-projects-empty"
                    className="flex items-center justify-center gap-2 rounded-xl bg-surface px-3 py-6 text-sm text-text-secondary"
                  >
                    <FolderGit2 className="size-4" aria-hidden />
                    {t('workbench.cloud_work_no_projects')}
                  </div>
                )}
              </section>
              {isDesktop && (
                <div
                  data-testid="cloud-work-local-device-guidance"
                  className="mt-4 flex items-center gap-2 border-t border-border pt-3 text-xs text-text-secondary"
                >
                  <Info aria-hidden className="size-3.5 shrink-0" />
                  <span>{t('workbench.cloud_work_local_device_guidance')}</span>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="ml-auto shrink-0 px-0 text-xs"
                    data-testid="cloud-work-local-version-button"
                    onClick={() => navigateTo('/settings/about')}
                  >
                    {t('workbench.cloud_work_local_version')}
                  </Button>
                </div>
              )}
            </div>
          </main>
        </WorkbenchRouteLayout>
      </div>
    </div>
  )
}
