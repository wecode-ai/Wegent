import {
  StandInDirectoryContext,
  useWindowStandInDirectory,
} from '@/features/workbench/useStandInMessageReminders'
import { ProjectControl } from '@/features/workbench/ProjectControl'
import { useProjectProviderRequested } from '@/features/workbench/projectSource'
import { SmartAppControl } from '@/features/harness-apps/SmartAppControl'
import { createWorkspaceTabSurfaceBinding } from '@/features/workspace-tabs/workspaceTabSurfaceBinding'
import { isPopoutWindowRuntime } from './appWindowIdentity'

import { LOCAL_USER } from '@/api/local/localSession'
import {
  RuntimeInteractionsPage,
  WorkspaceAppSidebarContent,
} from '@/features/workspace-tabs/WorkspaceViews'
import { useSidebarWidth } from '@/components/layout/useResizableSidebar'
import {
  usePortalTargetRef,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { WorkspaceRailActions } from '@/features/workspace-tabs/WorkspaceRailActions'
import { useDesktopSidebarToggleRequest } from '@/components/layout/useDesktopSidebarCollapsed'
import {
  INTERACTIONS_PATH,
  useRuntimeInteractions,
} from '@/features/notifications/RuntimeInteractionsContext'
import { useAvailableDshRoutes } from '@/features/dsh-runtime/useAvailableDshRoutes'
import {
  Activity,
  type ReactNode,
  type Ref,
  useCallback,
  memo,
  useMemo,
  useRef,
  useState,
  useContext,
  useSyncExternalStore,
} from 'react'
import { IssueDetailDraftProvider } from '@wegent/collaboration'
import { PlugZap } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/features/auth/useAuth'
import type { WorkbenchProviderProps } from '@/features/workbench/workbenchContextTypes'
import { WorkbenchProvider } from '@/features/workbench/WorkbenchProvider'
import {
  ActiveTaskNavigationContext,
  type TaskNavigation,
} from '@/features/workbench/workbenchContexts'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useResolvedWorkbenchServices } from '@/features/workbench/useWorkbenchServiceGraph'
import { ReplyPredictionCoordinator } from '@/features/reply-predictions/ReplyPredictionCoordinator'
import { OidcCallbackPage } from '@/pages/OidcCallbackPage'
import { LoginPage } from '@/pages/LoginPage'
import { WeworkAuthorizePage } from '@/pages/WeworkAuthorizePage'
import { PopoutWorkbenchPage } from '@/pages/PopoutWorkbenchPage'
import { stripAppBasePath } from '@/config/runtime'
import { AppIframe } from '@/components/topnav/AppIframe'
import { HarnessAppLaunchSurface } from '@/features/harness-apps/HarnessAppLaunchSurface'
import { useHarnessAppView } from '@/features/harness-apps/harnessAppViews'
import {
  harnessAppInstallationIdFromPath,
  useHarnessAppTabState,
} from '@/features/harness-apps/harnessAppLaunchState'
import {
  getDesktopWindowLabel,
  isElectronRuntime,
  isIsolatedSurfaceWindow,
} from '@/lib/runtime-environment'
import { useCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { cn } from '@/lib/utils'
import { isSettingsRoute } from '@/lib/navigation'
import { useResolvedAppPreferences } from '@/features/app-preferences/useAppPreferencesState'
import { useIsolatedSurfaceRouteState } from '@/hooks/useIsolatedSurfaceRoute'
import {
  formatIsolatedSurfaceTarget,
  type IsolatedSurfaceRouteState,
} from '@/lib/isolatedSurfaceRouteState'
import { useTranslation } from '@/hooks/useTranslation'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { inferWorkspaceTabKind, type WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import { useNamedWorkspaceTab } from '@/features/workspace-tabs/workspaceTabTitles'
import type { HarnessAppInstallation } from '@/api/local/harnessApps'
import type { User } from '@/types/api'
import { WorkspaceTabPortalOwner } from '@/components/topnav/TitlebarActionsPortal'
import { DshAppSurface } from '@/features/dsh-runtime/DshAppSurface'
import { DshRouteSurface } from '@/features/dsh-runtime/DshRouteSurface'
import { DshWorkspaceTabSurface } from '@/features/dsh-runtime/DshWorkspaceTabSurface'
import { resolveDshApp, type WeworkDshApp } from '@/features/dsh-runtime/dshApps'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import { dshWorkspaceTabIdFromPath } from '@/features/dsh-runtime/dshWorkspaceTabs'
import { deviceSurfaceExtension } from '@extensions/device-surface'
import { createAppRouteSession } from './appRouteSession'
import { WorkspaceTabsSessionContext } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { useCurrentLocation } from './appLocation'
import { WEWORK_EMBEDDED_PARAM } from '@wegent/collaboration/workbench-layout'
import { TEMPORARY_WEGENT_PREFIX } from '../electron/src/shared/browser-open-target'

function buildCloudAppUrl(url: string, token: string | null): string {
  if (!token) return url

  const authenticatedUrl = new URL(url)
  const basePath = authenticatedUrl.pathname.replace(/\/+$/, '')
  authenticatedUrl.pathname = `${basePath}/login/oidc`
  authenticatedUrl.searchParams.set('access_token', token)
  authenticatedUrl.searchParams.set('token_type', 'bearer')
  authenticatedUrl.searchParams.set('login_success', 'true')
  return authenticatedUrl.toString()
}

interface AppRoutesProps {
  onOpenWeworkForAppshot?: () => void
  onWorkbenchStartupReadyChange?: (ready: boolean) => void
}

function workspaceTabPath(tab: WorkspaceTab): string {
  return stripAppBasePath(new URL(tab.contentRoute, window.location.origin).pathname)
}

function workspaceTabIframe(
  tab: WorkspaceTab,
  wegentUrl: string | null | undefined,
  harnessApp: HarnessAppInstallation | null,
  browserLabel: string | undefined,
  cloudBrowserLabel: string | undefined
): {
  appKey: string
  cloud?: boolean
  embeddedBrowserLabel?: string
  embeddedBrowserOwner?: string
  embeddedWorkbench?: boolean
  src: string
  title: string
} | null {
  const tabUrl = new URL(tab.contentRoute, window.location.origin)
  const tabPath = stripAppBasePath(tabUrl.pathname)
  const appId = tabPath.match(/^\/app\/([^/]+)/)?.[1]
  if (!appId) return null
  const app = resolveDshApp(appId)
  if (app?.mode === 'iframe') {
    const appPrefix = `/app/${appId}`
    const requestedCloudPath = tabPath.slice(appPrefix.length)
    const cloudPath = requestedCloudPath || app.cloudPath || ''
    const destination = `${cloudPath}${tabUrl.search}`
    const cloud = app.urlSource === 'cloud-web'
    let src = cloud ? resolveCloudAppUrl(wegentUrl, destination) : app.url
    if (src && app.embeddedWorkbench) {
      const embedded = new URL(src)
      embedded.searchParams.set(WEWORK_EMBEDDED_PARAM, '1')
      src = embedded.toString()
    }
    return src
      ? {
          appKey: app.id,
          cloud,
          embeddedBrowserLabel: cloud ? cloudBrowserLabel : undefined,
          embeddedWorkbench: app.embeddedWorkbench,
          src,
          title: app.label,
        }
      : null
  }
  return harnessApp?.webUrl && browserLabel
    ? {
        appKey: appId,
        embeddedBrowserLabel: browserLabel,
        embeddedBrowserOwner: `smart-app:${harnessApp.id}`,
        src: harnessApp.webUrl,
        title: harnessApp.manifest.displayName,
      }
    : null
}

function resolveCloudAppUrl(
  wegentUrl: string | null | undefined,
  destination: string | undefined
): string | null {
  if (!wegentUrl) return null
  if (!destination) return wegentUrl

  const url = new URL(wegentUrl)
  if (url.pathname.endsWith('/login/oidc')) {
    url.searchParams.set('redirect', destination)
    return url.toString()
  }
  const requested = new URL(destination, 'https://wework.invalid')
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${requested.pathname}`
  url.search = requested.search
  return url.toString()
}

function workspaceTabDshApp(
  path: string,
  workspaceKind: ReturnType<typeof inferWorkspaceTabKind>,
  apps: readonly WeworkDshApp[]
): WeworkDshApp | null {
  const match = path.match(/^\/app\/([^/]+)$/)
  if (match) {
    const app = apps.find(app => app.id === match[1])
    return app?.mode === 'surface' ? app : null
  }
  return (
    apps.find(
      app =>
        app.module &&
        (workspaceKind === 'task' || workspaceKind === 'board') &&
        app.workspaceKinds?.includes(workspaceKind)
    ) ?? null
  )
}

function reloadIsolatedSurface(): void {
  window.location.reload()
}

function UnavailableWorkspaceRoute({ path, onRetry }: { path: string; onRetry?: () => void }) {
  const { t } = useTranslation('common')
  return (
    <div
      className="flex h-full min-h-0 items-center justify-center p-5"
      data-testid="workspace-route-unavailable"
    >
      <div className="flex max-w-md flex-col items-center text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-muted text-text-secondary">
          <PlugZap aria-hidden="true" className="h-5 w-5" />
        </div>
        <h1 className="heading-small mt-4 text-text-primary">
          {t('workbench.workspace_route_unavailable_title', '此工作区不可用')}
        </h1>
        <p className="mt-2 text-sm leading-5 text-text-secondary">
          {t(
            'workbench.workspace_route_unavailable_description',
            '提供此页面的插件可能已停用或卸载。你可以关闭此标签页，或重新启用对应插件。'
          )}
        </p>
        <code className="mt-3 rounded-md bg-muted px-2 py-1 text-code text-text-secondary">
          {path}
        </code>
        {onRetry ? (
          <Button
            type="button"
            size="sm"
            className="mt-4"
            onClick={onRetry}
            data-testid="isolated-surface-retry-button"
          >
            {t('workbench.retry', '重试')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

// The search and queue shell need the workbench even without a conversation.
// Only load composer catalogs when a pending or historical detail can use them.
function InteractionWorkbench(props: WorkbenchProviderProps) {
  const interactions = useRuntimeInteractions()
  const loadCatalogs = Boolean(
    props.loadTaskComposerCatalogs &&
    (interactions?.pending.length ||
      interactions?.projectIssues?.items.length ||
      interactions?.history.length ||
      interactions?.replyDrafts.length)
  )
  // Draft edits do not change the catalog requirement.
  return useMemo(
    () => <WorkbenchProvider {...props} loadTaskComposerCatalogs={loadCatalogs} />,
    [props, loadCatalogs]
  )
}

// Activity defers updates to hidden children. Commit panel identity and
// accessibility with the selection, even when its contents are suspended.
function WorkspacePanel({
  tab,
  active,
  backdrop = false,
  keepAlive = false,
  appLayout = false,
  panelRef,
  children,
}: {
  tab: WorkspaceTab
  active: boolean
  backdrop?: boolean
  keepAlive?: boolean
  appLayout?: boolean
  panelRef?: Ref<HTMLDivElement>
  children: ReactNode
}) {
  return (
    <div
      ref={panelRef}
      data-workspace-backdrop={backdrop || undefined}
      className={cn(
        'h-full min-h-0 min-w-0 overflow-hidden',
        backdrop ? 'pointer-events-none absolute inset-0 isolate' : 'relative',
        appLayout && 'flex',
        !active && !backdrop && 'hidden',
        active && tab.contentRoute.startsWith(INTERACTIONS_PATH) && 'z-chrome'
      )}
      data-testid={`workspace-tab-content-${tab.id}`}
      data-workspace-tab-content={tab.id}
      id={`workspace-tab-content-${tab.id}`}
      role="tabpanel"
      aria-label={tab.title}
      tabIndex={active ? 0 : -1}
      inert={!active}
      aria-hidden={!active}
    >
      <Activity mode={active || backdrop || keepAlive ? 'visible' : 'hidden'}>{children}</Activity>
    </div>
  )
}

// Reserve the same width as the title bar while loading the task list on first expansion.
function AppSidebarPanel({ children }: { children?: ReactNode }) {
  const width = useSidebarWidth()
  return (
    <div
      className="h-full shrink-0 bg-[rgb(var(--color-sidebar))] max-md:max-w-[calc(100dvw-3rem)]"
      style={{ width }}
    >
      {children}
    </div>
  )
}

function WorkspaceAppContent({
  collapsed,
  hidden = false,
  children,
}: {
  collapsed: boolean
  hidden?: boolean
  children: ReactNode
}) {
  const collapsedRef = usePortalTargetRef(
    useWorkspaceTabPortalTargetId('collapsed-workspace-sidebar')
  )
  return (
    <div
      ref={collapsed && !hidden ? collapsedRef : undefined}
      className={cn('relative h-full min-w-0 flex-1 overflow-hidden', hidden && 'hidden')}
    >
      {children}
    </div>
  )
}

interface WorkspaceTabSurfaceProps {
  backdrop?: boolean
  active: boolean
  cloudWebUrl: string | null | undefined
  cloudWebSession?: string
  lifecycleStore: RuntimeTaskLifecycleStore
  nativeWorkbenchKind?: 'task' | 'board'
  harnessAppViews?: ReturnType<typeof createAppRouteSession>['harnessAppViews']
  onOpenWeworkForAppshot?: () => void
  onWorkbenchStartupReadyChange?: (ready: boolean) => void
  services: WorkbenchServices
  settingsRoute?: string
  tab: WorkspaceTab
  user: User
}

export const WorkspaceTabSurface = memo(function WorkspaceTabSurface({
  active,
  backdrop,
  cloudWebUrl,
  cloudWebSession,
  lifecycleStore,
  nativeWorkbenchKind,
  harnessAppViews,
  onOpenWeworkForAppshot,
  onWorkbenchStartupReadyChange,
  services,
  settingsRoute,
  tab: sourceTab,
  user,
}: WorkspaceTabSurfaceProps) {
  const ownerTab = useNamedWorkspaceTab(sourceTab)
  const apps = useDshSlotEntries<WeworkDshApp>(WEWORK_DSH_SLOTS.app)
  const routes = useAvailableDshRoutes()
  // Settings temporarily covers this tab without taking ownership of its WebView.
  const tab = settingsRoute ? { ...ownerTab, contentRoute: settingsRoute } : ownerTab
  const tabPath = workspaceTabPath(tab)
  const tabSearch = new URL(tab.contentRoute, window.location.origin).search
  const dshWorkspaceTabId = dshWorkspaceTabIdFromPath(tabPath)
  const dshWorkspaceTabActive = Boolean(dshWorkspaceTabId)
  const harnessAppInstallationId = harnessAppInstallationIdFromPath(
    settingsRoute ? workspaceTabPath(ownerTab) : tabPath
  )
  const { launch, installation } = useHarnessAppTabState(harnessAppInstallationId)
  const harnessAppLaunch = settingsRoute ? null : launch
  const stopped = launch?.status === 'stopped'
  const appView = useHarnessAppView(harnessAppViews, stopped ? null : harnessAppInstallationId)
  const cloudBrowserLabel = cloudWebSession
    ? `${TEMPORARY_WEGENT_PREFIX}${cloudWebSession}:${ownerTab.id}`
    : undefined
  const iframe = workspaceTabIframe(
    tab,
    cloudWebUrl,
    installation,
    appView?.browserLabel,
    cloudBrowserLabel
  )
  const projectRequested = useProjectProviderRequested(active && Boolean(iframe))
  const auxiliaryRoute = routes.find(route => route.path === tabPath) ?? null
  const inferredNativeKind = inferWorkspaceTabKind(tabPath)
  const retainedNativeKind = nativeWorkbenchKind ?? inferredNativeKind
  const routedDshApp = workspaceTabDshApp(tabPath, inferredNativeKind, apps)
  const retainedNativeApp = workspaceTabDshApp('', retainedNativeKind, apps)
  const nativeDshApp = routedDshApp?.mode === 'native' ? routedDshApp : retainedNativeApp
  const surfaceDshApp = routedDshApp?.mode === 'surface' ? routedDshApp : null
  const nativeWorkbenchRoute = Boolean(
    (inferredNativeKind === 'task' || inferredNativeKind === 'board') &&
    nativeDshApp?.workspaceKinds?.includes(inferredNativeKind)
  )
  const auxiliaryActive = Boolean(auxiliaryRoute || surfaceDshApp) || dshWorkspaceTabActive
  const harnessAppLaunchActive = Boolean(harnessAppLaunch)
  const ownsHarnessApp = Boolean(harnessAppViews && harnessAppInstallationId)
  const harnessAppRouteActive = !settingsRoute && ownsHarnessApp
  const embeddedApp = Boolean(iframe || harnessAppRouteActive || harnessAppLaunchActive)
  // Pages with their own workbench already provide navigation.
  const appLayout =
    useUnifiedWorkspace() &&
    ((embeddedApp && !iframe?.embeddedWorkbench) || Boolean(surfaceDshApp) || dshWorkspaceTabActive)
  // Each app tab starts closed. Retain the task inventory after the first explicit expansion.
  const [appSidebarExpanded, setAppSidebarExpanded] = useState<boolean>()
  const appSidebarMounted = appLayout && appSidebarExpanded !== undefined
  const showAppSidebar = appLayout && appSidebarExpanded === true
  const appSidebarVisible = active && showAppSidebar
  const appSidebarCollapsed = appLayout && active && !appSidebarExpanded
  useDesktopSidebarToggleRequest(() => setAppSidebarExpanded(open => !open), active && appLayout)
  const nativeWorkbenchActive =
    nativeWorkbenchRoute && !iframe && !auxiliaryActive && !harnessAppLaunchActive
  // Only the destination composer can own both the draft and its in-memory trial guide.
  const taskRouteActive =
    active && nativeWorkbenchActive && nativeDshApp?.workspaceKinds?.[0] !== 'board'
  const unavailableRouteActive =
    !nativeWorkbenchActive &&
    !iframe &&
    !auxiliaryActive &&
    !harnessAppLaunchActive &&
    !harnessAppRouteActive
  // A surviving page needs a fresh catalog only if launch still needs input.
  // Running pages and accepted launches already have everything they need.
  const needsProvider = ownsHarnessApp
    ? Boolean(
        appView?.launch &&
        (!appView.promoted || (!installation?.webUrl && launch?.status !== 'starting'))
      )
    : !iframe
  const [surfaceHistory, setSurfaceHistory] = useState(() => ({
    iframe,
    hasMountedProvider: needsProvider,
    hasMountedWorkbench: nativeWorkbenchActive,
  }))
  // A pinned app can outlive its launcher. Release the catalog on stop, but
  // preserve any native workbench session that already owns this tab.
  const appOnly = ownsHarnessApp && !surfaceHistory.hasMountedWorkbench
  // Settings can cover a page without unmounting it. Release the guest when its session ends.
  const retained = surfaceHistory.iframe
  const cloudSessionEnded =
    retained?.cloud && (!cloudWebUrl || retained.embeddedBrowserLabel !== cloudBrowserLabel)
  const nextIframe =
    iframe &&
    retained?.src === iframe.src &&
    retained.embeddedWorkbench === iframe.embeddedWorkbench &&
    retained.embeddedBrowserLabel === iframe.embeddedBrowserLabel &&
    retained.title === iframe.title
      ? retained
      : (iframe ?? (stopped || cloudSessionEnded ? null : retained))
  const nextSurfaceHistory = {
    iframe: nextIframe,
    hasMountedProvider:
      needsProvider || (surfaceHistory.hasMountedProvider && !(appOnly && stopped)),
    hasMountedWorkbench: surfaceHistory.hasMountedWorkbench || nativeWorkbenchActive,
  }
  if (
    nextSurfaceHistory.iframe !== surfaceHistory.iframe ||
    nextSurfaceHistory.hasMountedProvider !== surfaceHistory.hasMountedProvider ||
    nextSurfaceHistory.hasMountedWorkbench !== surfaceHistory.hasMountedWorkbench
  ) {
    setSurfaceHistory(nextSurfaceHistory)
  }

  const renderedIframe = nextSurfaceHistory.iframe
  // Settings can borrow a provider without keeping its subscriptions on every background page.
  const loadTaskComposerCatalogs = nextSurfaceHistory.hasMountedProvider || Boolean(settingsRoute)
  // A sidebar alone needs the task list, but does not own remote project synchronization.
  const workbenchRequested = projectRequested || loadTaskComposerCatalogs
  const providerActive = workbenchRequested || appSidebarVisible
  const renderProvider = providerActive || appSidebarMounted
  const renderWorkbench = surfaceHistory.hasMountedWorkbench || nativeWorkbenchActive
  // Fixed native tabs behave like desktop tabs: mount once, preserve their
  // effects and in-memory UI state, and remove them from layout and paint while inactive.
  const keepNativeWorkbenchActive =
    Boolean(nativeWorkbenchKind || tab.kind === 'task' || tab.kind === 'board') && renderWorkbench
  // App WebViews own in-memory page state that is lost when React Activity
  // disconnects their effects. Keep the current iframe route connected while
  // inactive; AppIframe hides the native WebView through its active prop.
  const keepIframeActive = Boolean(iframe)
  // Keep a Smart app's launcher connected even while a reopen waits in the lifecycle queue.
  const keepSurfaceActive =
    keepNativeWorkbenchActive || keepIframeActive || harnessAppRouteActive || harnessAppLaunchActive

  const [surfaceBinding] = useState(createWorkspaceTabSurfaceBinding)
  const bindSurface = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return
      return surfaceBinding.attach(element, {
        active,
        tabId: tab.id,
        native:
          renderProvider && renderWorkbench && nativeDshApp
            ? {
                appId: nativeDshApp.id,
                hasModule: Boolean(nativeDshApp.module),
                tabId: tab.id,
                active: active && nativeWorkbenchActive,
              }
            : undefined,
        surface:
          renderProvider && surfaceDshApp
            ? {
                appId: surfaceDshApp.id,
                hasModule: Boolean(surfaceDshApp.module),
                tabId: tab.id,
                active,
              }
            : undefined,
      })
    },
    [
      surfaceBinding,
      active,
      tab.id,
      renderProvider,
      renderWorkbench,
      nativeDshApp,
      surfaceDshApp,
      nativeWorkbenchActive,
    ]
  )

  const workbenchContent = (
    <>
      {appSidebarMounted && (
        <Activity mode={appSidebarVisible ? 'visible' : 'hidden'}>
          <AppSidebarPanel>
            <WorkspaceAppSidebarContent onCollapse={() => setAppSidebarExpanded(false)} />
          </AppSidebarPanel>
        </Activity>
      )}
      {renderWorkbench ? (
        <div
          data-testid="desktop-workbench-surface"
          data-collaboration-workbench=""
          className={cn('h-full', !nativeWorkbenchActive && 'hidden')}
          aria-hidden={!nativeWorkbenchActive}
        >
          {nativeDshApp ? (
            <DshAppSurface active={active && nativeWorkbenchActive} app={nativeDshApp} tab={tab} />
          ) : null}
        </div>
      ) : null}
      {auxiliaryRoute ? (
        <div data-testid="desktop-auxiliary-surface" className="h-full">
          <DshRouteSurface
            active={active}
            route={auxiliaryRoute}
            search={tabSearch}
            workspaceTabId={tab.id}
          />
        </div>
      ) : null}
      {surfaceDshApp || dshWorkspaceTabActive ? (
        <WorkspaceAppContent collapsed={appSidebarCollapsed}>
          {surfaceDshApp ? <DshAppSurface active={active} app={surfaceDshApp} tab={tab} /> : null}
          {dshWorkspaceTabActive ? (
            <DshWorkspaceTabSurface active={active} path={tabPath} tab={tab} />
          ) : null}
        </WorkspaceAppContent>
      ) : null}
      {unavailableRouteActive ? <UnavailableWorkspaceRoute path={tabPath} /> : null}
    </>
  )
  const surface = (
    <WorkspaceTabPortalOwner ownerId={tab.id}>
      <WorkspacePanel
        tab={tab}
        active={active}
        backdrop={backdrop}
        keepAlive={keepSurfaceActive}
        appLayout={appLayout}
        panelRef={bindSurface}
      >
        {/* Reserve the app's original width without activating a second task list. */}
        {backdrop && showAppSidebar && <AppSidebarPanel />}
        {renderProvider && (
          <Activity mode={providerActive ? 'visible' : 'hidden'}>
            <WorkbenchProvider
              lifecycleStore={lifecycleStore}
              appshotReceiver={
                active && onOpenWeworkForAppshot
                  ? { onOpenWework: onOpenWeworkForAppshot }
                  : undefined
              }
              taskRouteActive={taskRouteActive}
              services={services}
              user={user}
              onStartupReadyChange={active && !iframe ? onWorkbenchStartupReadyChange : undefined}
              harnessAppLaunch={nextSurfaceHistory.hasMountedProvider ? appView?.launch : undefined}
              workspaceTabId={tab.id}
              composerAppsSourceActive={active && !iframe}
              debugSnapshotEnabled={active && nativeWorkbenchActive}
              consumePluginTrials={taskRouteActive}
              temporaryProjectSession={
                appOnly
                  ? appSidebarExpanded === undefined
                  : !nextSurfaceHistory.hasMountedProvider && !appSidebarMounted
              }
              loadTaskComposerCatalogs={loadTaskComposerCatalogs}
              publishDebugSnapshots={active && !iframe}
              syncCoreDshModels={
                tab.fixed &&
                tab.kind === 'task' &&
                isElectronRuntime() &&
                getDesktopWindowLabel() === 'main'
              }
              syncRemoteProjects={active && workbenchRequested}
              syncRuntimeTaskLifecycle={active}
            >
              {workbenchContent}
            </WorkbenchProvider>
          </Activity>
        )}
        {renderedIframe || embeddedApp ? (
          <WorkspaceAppContent collapsed={appSidebarCollapsed} hidden={!embeddedApp}>
            {harnessAppRouteActive && harnessAppInstallationId && (harnessAppLaunch || !iframe) ? (
              <HarnessAppLaunchSurface
                installationId={harnessAppInstallationId}
                title={tab.title}
                launch={harnessAppLaunch}
              />
            ) : null}
            {renderedIframe ? (
              <div
                className={cn('absolute inset-0', (!iframe || harnessAppLaunchActive) && 'hidden')}
                aria-hidden={!iframe || harnessAppLaunchActive}
              >
                <AppIframe
                  key={renderedIframe.embeddedBrowserLabel}
                  active={active && Boolean(iframe) && !harnessAppLaunchActive}
                  backdrop={backdrop && Boolean(iframe) && !harnessAppLaunchActive}
                  appKey={renderedIframe.appKey}
                  edgeToEdge={Boolean(harnessAppInstallationId || renderedIframe.embeddedWorkbench)}
                  embeddedBrowserLabel={renderedIframe.embeddedBrowserLabel}
                  embeddedBrowserOwner={renderedIframe.embeddedBrowserOwner}
                  src={renderedIframe.src}
                  title={renderedIframe.title}
                  waitForContent={Boolean(harnessAppInstallationId)}
                  workspaceTabId={tab.id}
                />
              </div>
            ) : null}
          </WorkspaceAppContent>
        ) : null}
      </WorkspacePanel>
    </WorkspaceTabPortalOwner>
  )
  return (
    <IssueDetailDraftProvider scope={`${user.id}:${tab.id}`}>{surface}</IssueDetailDraftProvider>
  )
})

function WorkspaceDirectory({
  lifecycleStore,
  userId,
  services,
  children,
}: {
  lifecycleStore: RuntimeTaskLifecycleStore
  userId?: number
  services: WorkbenchServices
  children: ReactNode
}) {
  const directory = useWindowStandInDirectory(lifecycleStore.messageReceipts, userId, services)
  const navigation = useRef<TaskNavigation>(null)
  return (
    <StandInDirectoryContext.Provider value={directory}>
      <ActiveTaskNavigationContext value={navigation}>
        <WorkspaceRailActions services={services} />
        {children}
      </ActiveTaskNavigationContext>
    </StandInDirectoryContext.Provider>
  )
}

function IsolatedSurfaceRoute({
  routeState,
  registeredRoutes,
  lifecycleStore,
  services,
  user,
  pinNavigation,
  retryOnUnavailable,
}: {
  routeState: IsolatedSurfaceRouteState
  registeredRoutes: ReturnType<typeof useAvailableDshRoutes>
  lifecycleStore: RuntimeTaskLifecycleStore
  services: WorkbenchServices
  user: User
  pinNavigation: boolean
  retryOnUnavailable?: () => void
}) {
  if (routeState.kind !== 'surface-ready') {
    return (
      <div
        className="h-dvh min-h-0 overflow-hidden bg-background"
        data-testid="isolated-surface-route"
      >
        <UnavailableWorkspaceRoute path="isolated-surface" onRetry={retryOnUnavailable} />
      </div>
    )
  }
  const route = registeredRoutes.find(entry => entry.path === routeState.target.pathname)
  // The isolated surface owns its pinned route; child components cannot drive navigation.
  const onNavigate = pinNavigation ? () => {} : undefined
  return (
    <WorkbenchProvider
      lifecycleStore={lifecycleStore}
      services={services}
      user={user}
      debugSnapshotEnabled={false}
      consumePluginTrials={false}
      loadTaskComposerCatalogs={false}
      publishDebugSnapshots={false}
      syncCoreDshModels={false}
      syncRemoteProjects={false}
      syncRuntimeTaskLifecycle={false}
      syncStreams={false}
      devicesOnly
    >
      <div
        className="h-dvh min-h-0 overflow-hidden bg-background"
        data-testid="isolated-surface-route"
      >
        {route ? (
          <DshRouteSurface
            route={route}
            search={routeState.target.search}
            workspaceTabId="isolated-surface"
            onNavigate={onNavigate}
          />
        ) : (
          <UnavailableWorkspaceRoute
            path={routeState.target.pathname}
            onRetry={retryOnUnavailable}
          />
        )}
      </div>
    </WorkbenchProvider>
  )
}

export function AppRoutes({
  onWorkbenchStartupReadyChange,
  onOpenWeworkForAppshot,
}: AppRoutesProps = {}) {
  const { t } = useTranslation('common')
  const { pathname: path, search } = useCurrentLocation()
  const registeredRoutes = useAvailableDshRoutes()
  const isPopoutWindow = isPopoutWindowRuntime()
  const isolatedWindow = isIsolatedSurfaceWindow()
  const isIsolatedSurface = isolatedWindow || deviceSurfaceExtension.isIsolatedSurface(path, search)
  const isolatedRouteState = useIsolatedSurfaceRouteState(isolatedWindow)
  // A main-window URL that matches the public predicate is resolved from the
  // current location; only the isolated guest owns a pinned target.
  const effectiveIsolatedRouteState: IsolatedSurfaceRouteState =
    isolatedWindow || isolatedRouteState.kind !== 'surface-unavailable'
      ? isolatedRouteState
      : isIsolatedSurface
        ? { kind: 'surface-ready', target: { pathname: path, search } }
        : isolatedRouteState
  const { user, isLoading } = useAuth()
  const cloudConnection = useCloudConnection()
  const { loaded: preferencesLoaded } = useResolvedAppPreferences()
  const workspaceTabs = useOptionalWorkspaceTabs()
  const tabsSession = useContext(WorkspaceTabsSessionContext)
  const { user: workbenchIdentity, key: ownershipKey } = resolveWorkbenchOwnership(
    cloudConnection,
    user
  )
  const lifecycleStore = useMemo(() => new RuntimeTaskLifecycleStore(ownershipKey), [ownershipKey])
  const services = useResolvedWorkbenchServices(workbenchIdentity, cloudConnection)
  const routeSession = useMemo(
    () => createAppRouteSession({ tabs: tabsSession, lifecycleStore }),
    [tabsSession, lifecycleStore]
  )
  const taskActivityEnabled =
    !isLoading &&
    Boolean(user) &&
    preferencesLoaded &&
    path !== '/login' &&
    path !== '/login/oidc' &&
    path !== '/auth/wework/authorize' &&
    !isIsolatedSurface &&
    (isPopoutWindow || Boolean(workspaceTabs))
  const pluginUpdatesEnabled =
    isElectronRuntime() &&
    getDesktopWindowLabel() === 'main' &&
    !isLoading &&
    Boolean(user) &&
    preferencesLoaded &&
    path !== '/login' &&
    path !== '/login/oidc' &&
    !isIsolatedSurface
  const pluginUpdateProfile = useMemo(
    () => ({
      apiBaseUrl: cloudConnection.apiBaseUrl,
      token: cloudConnection.token,
      isConnected: cloudConnection.isConnected,
      socketBaseUrl: cloudConnection.socketBaseUrl,
      socketPath: cloudConnection.socketPath,
      userId: cloudConnection.user?.id,
    }),
    [
      cloudConnection.apiBaseUrl,
      cloudConnection.token,
      cloudConnection.isConnected,
      cloudConnection.socketBaseUrl,
      cloudConnection.socketPath,
      cloudConnection.user?.id,
    ]
  )
  const routeNotifications = useMemo(
    () => ({
      chatStream: services.chatStream,
      currentUserId: workbenchIdentity?.id,
      localUserId: LOCAL_USER.id,
      t,
    }),
    [services.chatStream, workbenchIdentity?.id, t]
  )
  const subscribeRoutes = useCallback(
    (listener: () => void) =>
      routeSession.subscribe(
        listener,
        { pathname: path, search },
        isPopoutWindow,
        services,
        taskActivityEnabled,
        routeNotifications,
        pluginUpdatesEnabled ? pluginUpdateProfile : undefined,
        workspaceTabs &&
          !isLoading &&
          user &&
          (getDesktopWindowLabel() !== 'main' || preferencesLoaded) &&
          path !== '/login' &&
          path !== '/login/oidc' &&
          !isIsolatedSurface
          ? { tabs: workspaceTabs, pathname: path }
          : undefined,
        workspaceTabs &&
          !isLoading &&
          user &&
          (getDesktopWindowLabel() !== 'main' || preferencesLoaded) &&
          path !== '/login' &&
          path !== '/login/oidc' &&
          !isIsolatedSurface
          ? {
              tabs: workspaceTabs,
              connection: cloudConnection,
              readStandInTask: services.standInApi?.readTask,
              t,
            }
          : undefined,
        services,
        !isIsolatedSurface
      ),
    [
      routeSession,
      path,
      search,
      isPopoutWindow,
      services,
      taskActivityEnabled,
      routeNotifications,
      pluginUpdatesEnabled,
      pluginUpdateProfile,
      workspaceTabs,
      isLoading,
      user,
      preferencesLoaded,
      cloudConnection,
      t,
      isIsolatedSurface,
    ]
  )
  const mountedTabs = useSyncExternalStore(
    subscribeRoutes,
    routeSession.getSnapshot,
    routeSession.getSnapshot
  )
  // The active tab can precede the session notification on its first visit.
  const openTabs = workspaceTabs?.tabs
  const firstVisit =
    workspaceTabs && !mountedTabs.ids.has(workspaceTabs.activeTabId)
      ? workspaceTabs.activeTabId
      : undefined
  const mountedWorkspaceTabs = useMemo(
    () => openTabs?.filter(tab => tab.id === firstVisit || mountedTabs.ids.has(tab.id)) ?? [],
    [openTabs, mountedTabs.ids, firstVisit]
  )
  const nextNativeWorkbenchKinds = mountedTabs.nativeWorkbenchKinds

  // Isolated guests keep their pinned target across auth recovery instead of
  // letting a drifted URL or an auth redirect rewrite the post-login destination.
  const isolatedAuthRedirectTarget =
    effectiveIsolatedRouteState.kind === 'auth-recovery'
      ? formatIsolatedSurfaceTarget(effectiveIsolatedRouteState.target)
      : undefined

  // An isolated guest without a valid pinned target never falls back to the
  // workbench or a login loop; it stays inside the unavailable surface state.
  if (isolatedWindow && effectiveIsolatedRouteState.kind === 'surface-unavailable') {
    return (
      <div
        className="h-dvh min-h-0 overflow-hidden bg-background"
        data-testid="isolated-surface-route"
      >
        <UnavailableWorkspaceRoute path={path} onRetry={reloadIsolatedSurface} />
      </div>
    )
  }

  if (path === '/login') {
    return <LoginPage redirectTargetOverride={isolatedAuthRedirectTarget} />
  }

  if (path === '/login/oidc') {
    return <OidcCallbackPage redirectTargetOverride={isolatedAuthRedirectTarget} />
  }

  if (path === '/auth/wework/authorize') {
    return <WeworkAuthorizePage />
  }

  if (isLoading || !user) {
    if (!isolatedWindow) return null
    return (
      <div
        className="h-dvh min-h-0 overflow-hidden bg-background"
        data-testid="isolated-surface-loading"
      />
    )
  }

  // Route surfaces and their sidebars must read one resolved preference snapshot.
  // Mounting them before it is available makes experimental navigation items briefly
  // disappear when a route change creates a new sidebar instance.
  if (!preferencesLoaded) {
    if (!isolatedWindow) return null
    return (
      <div
        className="h-dvh min-h-0 overflow-hidden bg-background"
        data-testid="isolated-surface-loading"
      />
    )
  }

  if (isIsolatedSurface) {
    return (
      <IsolatedSurfaceRoute
        routeState={effectiveIsolatedRouteState}
        registeredRoutes={registeredRoutes}
        lifecycleStore={lifecycleStore}
        services={services}
        user={user}
        pinNavigation={isolatedWindow}
        retryOnUnavailable={isolatedWindow ? reloadIsolatedSurface : undefined}
      />
    )
  }

  if (isPopoutWindow) {
    return (
      <ReplyPredictionCoordinator services={services} store={lifecycleStore}>
        <WorkbenchProvider
          lifecycleStore={lifecycleStore}
          services={services}
          user={user}
          onStartupReadyChange={onWorkbenchStartupReadyChange}
        >
          <PopoutWorkbenchPage />
        </WorkbenchProvider>
      </ReplyPredictionCoordinator>
    )
  }

  if (!workspaceTabs) return null
  const backdropId = workspaceTabs.backdrop?.id
  const cloudWebUrl = cloudConnection.webUrl
    ? buildCloudAppUrl(cloudConnection.webUrl, cloudConnection.token)
    : cloudConnection.webUrl
  return (
    <ReplyPredictionCoordinator services={services} store={lifecycleStore}>
      {isElectronRuntime() && getDesktopWindowLabel() === 'main' && (
        <SmartAppControl
          key={ownershipKey}
          services={services}
          connection={cloudConnection}
          tabs={workspaceTabs}
          t={t}
        />
      )}
      <WorkspaceDirectory
        lifecycleStore={lifecycleStore}
        userId={workbenchIdentity?.id}
        services={services}
      >
        <ProjectControl ownershipKey={ownershipKey}>
          {mountedWorkspaceTabs.map(tab =>
            tab.contentRoute.startsWith(INTERACTIONS_PATH) ? (
              <WorkspaceTabPortalOwner key={tab.id} ownerId={tab.id}>
                <WorkspacePanel tab={tab} active={tab.id === workspaceTabs.activeTabId}>
                  <InteractionWorkbench
                    lifecycleStore={lifecycleStore}
                    services={services}
                    user={user}
                    workspaceTabId={tab.id}
                    appshotReceiver={
                      tab.id === workspaceTabs.activeTabId && onOpenWeworkForAppshot
                        ? { onOpenWework: onOpenWeworkForAppshot }
                        : undefined
                    }
                    loadTaskComposerCatalogs={tab.id === workspaceTabs.activeTabId}
                    composerAppsSourceActive={tab.id === workspaceTabs.activeTabId}
                    debugSnapshotEnabled={false}
                    publishDebugSnapshots={false}
                    consumePluginTrials={false}
                    syncCoreDshModels={false}
                    syncRemoteProjects={tab.id === workspaceTabs.activeTabId}
                    syncRuntimeTaskLifecycle={tab.id === workspaceTabs.activeTabId}
                    onStartupReadyChange={
                      tab.id === workspaceTabs.activeTabId
                        ? onWorkbenchStartupReadyChange
                        : undefined
                    }
                  >
                    <IssueDetailDraftProvider scope={`${user.id}:${tab.id}`}>
                      <RuntimeInteractionsPage
                        previousTabId={
                          tab.id === workspaceTabs.activeTabId
                            ? workspaceTabs.previousTabId
                            : undefined
                        }
                        active={tab.id === workspaceTabs.activeTabId}
                        selectedId={new URL(
                          tab.contentRoute,
                          window.location.origin
                        ).searchParams.get('interaction')}
                      />
                    </IssueDetailDraftProvider>
                  </InteractionWorkbench>
                </WorkspacePanel>
              </WorkspaceTabPortalOwner>
            ) : (
              <WorkspaceTabSurface
                backdrop={tab.id === backdropId}
                onOpenWeworkForAppshot={onOpenWeworkForAppshot}
                key={tab.id}
                active={tab.id === workspaceTabs.activeTabId}
                lifecycleStore={lifecycleStore}
                nativeWorkbenchKind={nextNativeWorkbenchKinds.get(tab.id)}
                harnessAppViews={routeSession.harnessAppViews}
                services={services}
                cloudWebUrl={cloudWebUrl}
                cloudWebSession={cloudConnection.impersonation?.webSessionId}
                onWorkbenchStartupReadyChange={onWorkbenchStartupReadyChange}
                tab={tab}
                settingsRoute={
                  tab.id === workspaceTabs.activeTabId && isSettingsRoute(path)
                    ? `${path}${search}`
                    : undefined
                }
                user={user}
              />
            )
          )}
        </ProjectControl>
      </WorkspaceDirectory>
    </ReplyPredictionCoordinator>
  )
}
