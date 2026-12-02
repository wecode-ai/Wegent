import { DesktopWorkbenchLayout } from './DesktopWorkbenchLayout'
import { MobileWorkbenchLayout } from './MobileWorkbenchLayout'
import type { WeworkDshAppModuleProps } from '@/features/dsh-runtime/DshAppSurface'
import { SystemDragBridge } from '@/features/system-drag/SystemDragBridge'
import { useIsMobile } from '@/hooks/useIsMobile'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { shouldUseMobileWorkbenchLayout } from '@/lib/workbench-layout-mode'

export default function CoreAppSurface({ active, app }: WeworkDshAppModuleProps) {
  const surfaceKind = app.workspaceKinds?.[0]
  const isDesktop = isElectronRuntime()
  const isMobileViewport = useIsMobile()
  if (!surfaceKind) return null

  return (
    <>
      {isDesktop && active ? <SystemDragBridge /> : null}
      {surfaceKind === 'task' && shouldUseMobileWorkbenchLayout({ isMobileViewport, isDesktop }) ? (
        <MobileWorkbenchLayout />
      ) : (
        <DesktopWorkbenchLayout routeActive={active} surfaceKind={surfaceKind} />
      )}
    </>
  )
}
