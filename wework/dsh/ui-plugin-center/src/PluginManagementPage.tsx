import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { createPluginRouteRuntimeTaskOpener } from './plugin-route-navigation'
import { PluginManagementWorkspace } from './PluginManagementWorkspace'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { initializePluginDevelopmentProject } from '@/features/dsh-plugins/pluginDevelopment'
import { pluginDevelopmentInitialInput } from '@/features/dsh-plugins/pluginDevelopment'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { getPreferredStandaloneDeviceId } from '@/lib/device-selection'
import { openNativeDirectoryPicker } from '@/lib/native-directory-picker'

export function PluginManagementPage() {
  const { t } = useTranslation('common')
  const cloudConnection = useOptionalCloudConnection()
  const { state, openRuntimeTask, openStandaloneWorkspace } = useWorkbench()
  const handleOpenRuntimeTask = createPluginRouteRuntimeTaskOpener(openRuntimeTask)

  const handleCreateWeworkPlugin = async () => {
    const sourceRoot = await openNativeDirectoryPicker()
    if (!sourceRoot) return
    const deviceId = getPreferredStandaloneDeviceId(
      state.devices,
      state.standaloneDeviceId ?? state.user?.preferences?.default_execution_target
    )
    if (!deviceId) throw new Error(t('workbench.no_local_device', '没有可用的本地设备'))
    const plugin = await initializePluginDevelopmentProject(sourceRoot)
    await openStandaloneWorkspace(
      deviceId,
      plugin.sourceRoot,
      plugin.displayName,
      [plugin.sourceRoot],
      {
        initialInput: pluginDevelopmentInitialInput(
          t('workbench.plugin_development_name', 'Wework 插件开发'),
          t('workbench.plugin_development_initial_prompt', '开发这个 Wework 插件：')
        ),
        rightSidebarTab: { type: 'wework-plugin-developer.debug' },
      }
    )
  }

  return (
    <div className="relative flex h-full overflow-hidden bg-background text-text-primary">
      <WorkbenchRouteLayout
        activeItem="plugins"
        onOpenRuntimeTask={handleOpenRuntimeTask}
        showSidebarToggle={false}
      >
        {({ sidebarCollapsed, topBarLeftActions }) => (
          <PluginManagementWorkspace
            cloudApiBaseUrl={cloudConnection.apiBaseUrl}
            cloudToken={cloudConnection.token}
            sidebarCollapsed={sidebarCollapsed}
            topBarLeftActions={topBarLeftActions}
            onCreateWeworkPlugin={handleCreateWeworkPlugin}
          />
        )}
      </WorkbenchRouteLayout>
    </div>
  )
}
