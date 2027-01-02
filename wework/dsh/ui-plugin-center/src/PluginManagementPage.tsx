import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { createPluginRouteRuntimeTaskOpener } from './plugin-route-navigation'
import { PluginManagementWorkspace } from './PluginManagementWorkspace'
import { lazy, Suspense } from 'react'

import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { initializePluginDevelopmentProject } from '@/features/dsh-plugins/pluginDevelopment'
import { pluginDevelopmentInitialInput } from '@/features/dsh-plugins/pluginDevelopment'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { getPreferredStandaloneDeviceId } from '@/lib/device-selection'
import { openNativeDirectoryPicker } from '@/lib/native-directory-picker'
import { navigateTo } from '@/lib/navigation'

const SkillManagementWorkspace = lazy(() => import('./capabilities/SkillManagementWorkspace'))

export function PluginManagementPage({
  search = '',
  onNavigate = navigateTo,
}: {
  search?: string
  onNavigate?(path: string): void
}) {
  const { t } = useTranslation('common')
  const params = new URLSearchParams(search)
  const mcp = params.get('tab') === 'mcp'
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
        {({ sidebarCollapsed, topBarLeftActions }) =>
          params.get('tab') === 'skills' ? (
            <Suspense fallback={null}>
              <SkillManagementWorkspace
                sidebarCollapsed={sidebarCollapsed}
                topBarLeftActions={topBarLeftActions}
                onBack={() => onNavigate('/plugins?tab=skills')}
              />
            </Suspense>
          ) : (
            <PluginManagementWorkspace
              initialTab={mcp ? 'mcp' : 'codex'}
              onCloseMcpShortcut={
                mcp && params.get('action') === 'add'
                  ? () => onNavigate('/plugins/manage?tab=mcp')
                  : undefined
              }
              cloudApiBaseUrl={cloudConnection.apiBaseUrl}
              cloudToken={cloudConnection.token}
              sidebarCollapsed={sidebarCollapsed}
              topBarLeftActions={topBarLeftActions}
              onCreateWeworkPlugin={handleCreateWeworkPlugin}
            />
          )
        }
      </WorkbenchRouteLayout>
    </div>
  )
}
