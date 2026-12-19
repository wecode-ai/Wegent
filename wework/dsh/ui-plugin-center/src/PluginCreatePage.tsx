import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { PluginCreateWorkspace } from './PluginCreateWorkspace'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { createPluginRouteRuntimeTaskOpener } from './plugin-route-navigation'

export function PluginCreatePage() {
  const { openRuntimeTask } = useWorkbench()
  const handleOpenRuntimeTask = createPluginRouteRuntimeTaskOpener(openRuntimeTask)

  return (
    <div className="relative flex h-full overflow-hidden bg-background text-text-primary">
      <WorkbenchRouteLayout
        activeItem="plugins"
        onOpenRuntimeTask={handleOpenRuntimeTask}
        showSidebarToggle={false}
      >
        {({ sidebarCollapsed, topBarLeftActions }) => (
          <PluginCreateWorkspace
            sidebarCollapsed={sidebarCollapsed}
            topBarLeftActions={topBarLeftActions}
          />
        )}
      </WorkbenchRouteLayout>
    </div>
  )
}
