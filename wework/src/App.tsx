import { AppUpdateProvider } from '@/features/app-update/AppUpdateProvider'
import { ProjectProgramProvider } from '@/features/todo/ProjectProgramProvider'
import { AppPreferencesProvider } from '@/features/app-preferences/AppPreferencesProvider'
import { AppearanceProvider } from '@/features/appearance'
import { AuthProvider } from '@/features/auth/AuthProvider'
import { CloudConnectionProvider } from '@/features/cloud-connection/CloudConnectionProvider'
import { ComputerUseActivityIndicator } from '@/features/computer-use/ComputerUseActivityIndicator'
import { DshRouteSurface } from '@/features/dsh-runtime/DshRouteSurface'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import type { WeworkDshRoute } from '@/features/dsh-runtime/dshRoutes'
import { useTranslation } from '@/hooks/useTranslation'
import { DshSlotSurface } from '@/features/dsh-runtime/DshSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { SystemDragPanel } from '@/features/system-drag/SystemDragPanel'
import { isDesktopRuntime, isIsolatedSurfaceWindow } from '@/lib/runtime-environment'
import { DesktopDownloadNotice } from '@/desktop/DesktopDownloadNotice'
import { TelemetryBridge } from '@/telemetry/TelemetryBridge'
import type { ReactNode } from 'react'
import { AppShell } from './AppShell'
import { useCurrentRoute } from './appLocation'
import { isPopoutWindowRuntime } from './appWindowIdentity'
export { WorkspaceTabSurface } from './AppWorkspaceRoutes'

export default function App() {
  const isolatedWindow = isIsolatedSurfaceWindow()
  const path = useCurrentRoute(pathname =>
    pathname === '/system-drag' || pathname === '/process-explorer' ? pathname : '/'
  )
  const content =
    isDesktopRuntime() && path === '/system-drag' ? (
      <SystemDragPanel />
    ) : isDesktopRuntime() && path === '/process-explorer' ? (
      <StandaloneRoute path={path} />
    ) : (
      <MainApp />
    )
  return (
    <AppEnvironment
      persistAppearance={
        !isDesktopRuntime() ||
        (!isolatedWindow &&
          !['/system-drag', '/process-explorer'].includes(path) &&
          !isPopoutWindowRuntime())
      }
    >
      <DshSlotSurface className="contents" slot={WEWORK_DSH_SLOTS.shellBefore} />
      {content}
      {!isolatedWindow && <ComputerUseActivityIndicator />}
      <DshSlotSurface className="contents" slot={WEWORK_DSH_SLOTS.shellAfter} />
    </AppEnvironment>
  )
}

function StandaloneRoute({ path }: { path: string }) {
  const { t } = useTranslation('common')
  const routes = useDshSlotEntries<WeworkDshRoute>(WEWORK_DSH_SLOTS.route)
  const route = routes.find(entry => entry.path === path)
  if (!route) {
    return (
      <p className="p-4 text-sm text-text-secondary" data-testid="standalone-route-unavailable">
        {t('workbench.extension_unavailable')}
      </p>
    )
  }
  return <DshRouteSurface route={route} search={window.location.search} workspaceTabId={path} />
}

function MainApp() {
  const content = (
    <CloudConnectionProvider>
      <AuthProvider>
        <TelemetryBridge />
        <DesktopDownloadNotice />
        <ProjectProgramProvider>
          <AppShell />
        </ProjectProgramProvider>
      </AuthProvider>
    </CloudConnectionProvider>
  )
  // The workbench window owns app updates and their dialogs; isolated surfaces
  // never auto-check, download, or show restart prompts over the guest content.
  if (isIsolatedSurfaceWindow()) return content
  return <AppUpdateProvider>{content}</AppUpdateProvider>
}

function AppEnvironment({
  children,
  persistAppearance = true,
}: {
  children: ReactNode
  persistAppearance?: boolean
}) {
  return (
    <AppearanceProvider persist={persistAppearance}>
      <AppPreferencesProvider>{children}</AppPreferencesProvider>
    </AppearanceProvider>
  )
}
