import { useProjectDeviceFilter } from '@/features/cloud-devices/useProjectDeviceVisibility'
import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { useCreatePermanentWorktree } from '@/components/layout/useCreatePermanentWorktree'
import { requestProjectCreateMode } from '@/components/layout/workbenchShellEvents'
import { DeviceSection } from './DeviceSection'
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
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Cloud, FolderGit2, Monitor, Plus, Settings } from 'lucide-react'
import { useCallback, useMemo, useSyncExternalStore } from 'react'

function projectInventory(
  devices: DeviceInfo[],
  projects: RuntimeProjectWork[] | undefined,
  filter: ReturnType<typeof useProjectDeviceFilter>
) {
  const cloudDevices = devices.flatMap(device => {
    if (device.device_type !== 'cloud' && device.device_type !== 'remote') return []
    const managed: ManagedDeviceInfo = {
      ...device,
      device_type: device.device_type,
      bind_shell: device.bind_shell === 'openclaw' ? 'openclaw' : 'claudecode',
    }
    return [managed]
  })
  const cloudDeviceIds = new Set(cloudDevices.map(device => device.device_id))
  const cloudProjects = (projects ?? []).filter(project => {
    if (filter && !filter.visible(project)) return false
    const stateDeviceId = project.project.stateDeviceId
    return (
      (stateDeviceId ? cloudDeviceIds.has(stateDeviceId) : false) ||
      project.deviceWorkspaces.some(workspace => cloudDeviceIds.has(workspace.deviceId))
    )
  })
  return { cloudDevices, cloudDeviceIds, cloudProjects }
}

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
  const isDesktop = isElectronRuntime()
  const {
    state,
    cloudWorkStatus,
    services,
    selectProject,
    openRuntimeTask,
    openStandaloneWorkspace,
    refreshDevices,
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
  const { cloudDevices, cloudDeviceIds, cloudProjects } = useMemo(
    () => projectInventory(devices, projects, filter),
    [devices, projects, filter]
  )
  const cloudConnection = useOptionalCloudConnection()
  const deviceCheck = cloudWorkStatus.deviceInventory
  const loadingDevices =
    cloudConnection.isConnected && (deviceCheck === 'idle' || deviceCheck === 'syncing')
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
            className="min-w-0 flex-1 overflow-y-auto bg-background"
          >
            <div className="mx-auto w-full max-w-5xl px-5 pb-14 pt-8 md:px-8">
              <header className="flex items-center justify-between gap-4">
                <div>
                  <h1 className="text-heading-md font-medium text-text-primary">
                    {t('workbench.cloud_work_title', '云端工作')}
                  </h1>
                  <p className="mt-1 text-sm text-text-secondary">
                    {t(
                      'workbench.cloud_work_page_description',
                      '查看云端设备资源状态并进入云端项目'
                    )}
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
                        onChanged={async deletedRegistrationId => {
                          if (deletedRegistrationId === undefined) {
                            await Promise.all([computerCollection.reload(), refreshCloudDevices()])
                            return
                          }
                          computerCollection.removeRegistration(deletedRegistrationId)
                          await refreshCloudDevices()
                        }}
                        icon={Monitor}
                      />
                    </div>
                  )}
                  {deviceCheck === 'unavailable' && (
                    <div role="alert" className="mb-4 flex items-center justify-between gap-2">
                      <p className="text-sm text-destructive">
                        {t('workbench.cloud_work_devices_load_failed')}
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 md:min-h-8"
                        data-testid="cloud-work-devices-retry"
                        onClick={() => void refreshCloudDevices()}
                      >
                        {t('workbench.retry')}
                      </Button>
                    </div>
                  )}
                  {cloudDevices.length > 0 ? (
                    <DeviceSection
                      title={t('workbench.cloud_work_available_devices', '云端与远程设备')}
                      devices={cloudDevices}
                      onChanged={refreshCloudDevices}
                      icon={Cloud}
                    />
                  ) : loadingDevices ? (
                    <p role="status" className="text-sm text-text-secondary">
                      {t('workbench.cloud_work_devices_loading')}
                    </p>
                  ) : deviceCheck !== 'unavailable' ? (
                    <div
                      data-testid="cloud-work-devices-empty"
                      className="rounded-xl border border-border px-4 py-8 text-center text-sm text-text-secondary"
                    >
                      {t('workbench.cloud_work_no_devices', '还没有可用的云端设备')}
                    </div>
                  ) : null}
                  {services?.personalAssistantAccountApi && cloudConnection.user && (
                    <DeviceAssistantControls
                      services={services}
                      userId={Number(cloudConnection.user.id)}
                      backendUrl={cloudConnection.apiBaseUrl ?? ''}
                      devices={devices}
                    />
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
        </WorkbenchRouteLayout>
      </div>
    </div>
  )
}
