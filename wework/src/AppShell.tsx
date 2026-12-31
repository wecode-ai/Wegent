import { WorkspaceAssignmentProvider } from '@/features/workspace-tabs/WorkspaceAssignmentProvider'
import { useTelemetryEnabled } from '@/telemetry/client'
import { useSessionTelemetryConsent } from '@/telemetry/sessionConsent'
import { NotificationTaskSourceProvider } from '@/features/notifications/NotificationTaskSource'
import { RuntimeInteractionsProvider } from '@/features/notifications/RuntimeInteractionsProvider'
import { RuntimeInteractionNotice } from '@/features/notifications/RuntimeInteractionNotice'
import { BrowserAgentApprovalNotice } from '@/features/notifications/BrowserAgentApprovalNotice'
import { PluginPythonRuntimeNotice } from '@/components/plugins/PluginPythonRuntimeNotice'
import { INTERACTIONS_PATH } from '@/features/notifications/RuntimeInteractionsContext'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { useAuth } from '@/features/auth/useAuth'
import { createModelLoadingTrace, logModelLoading } from '@/lib/model-loading-diagnostics'
import { RunnerUiContext, RunnerSelectionHost } from '@wegent/collaboration'
import {
  reconnectOwnershipKey,
  resolveWorkbenchOwnership,
} from '@/features/workbench/workbenchOwnership'
import { RuntimeTaskCloseGuard } from '@/features/workbench/RuntimeTaskCloseGuard'
import { getWorkbenchBackground, useOptionalAppearance } from '@/features/appearance'
import { ChromeTitlebar } from '@/components/topnav/ChromeTitlebar'
import { WorkbenchStatusLayout } from '@/components/layout/WorkbenchStatusBar'
import { useChromeTabs } from '@/components/topnav/useChromeTabs'
import {
  getDesktopWindowLabel,
  isDesktopRuntime,
  isElectronRuntime,
  isIsolatedSurfaceWindow,
} from '@/lib/runtime-environment'
import { LocalRuntimeInitializer } from '@/features/local-runtime/LocalRuntimeInitializer'
import { LocalRuntimeNotice } from '@/features/local-runtime/LocalRuntimeNotice'
import { MacOSTitleBarDragRegion } from '@/components/layout/MacOSTitleBarDragRegion'
import { CodexHomeInitializer } from '@/features/local-runtime/CodexHomeInitializer'
import { useCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ArrowLeftRight, Undo2 } from 'lucide-react'
import { CloudModelCatalogSyncDialogHost } from '@/features/model-settings/cloudModelCatalogSync'
import { cn } from '@/lib/utils'
import { createHttpClient } from '@/api/http'
import { createRuntimeWorkApi } from '@/api/runtimeWork'
import { KEYBINDINGS_CHANGED_EVENT } from '@/lib/keybindings'
import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { useTranslation } from '@/hooks/useTranslation'
import { WorkspaceTabsProvider } from '@/features/workspace-tabs/WorkspaceTabsContext'
import { createWorkspaceTab, workspaceTabParams } from '@/features/workspace-tabs/workspaceTabs'
import { projectSpaceRefFromRoute } from '@/features/todo/projectSpaceRoute'
import { harnessAppRoute } from '@/features/harness-apps/harnessAppTabs'
import { useDshClientContext } from '@/features/dsh-runtime/DshClientContext'
import { useAvailableDshRoutes } from '@/features/dsh-runtime/useAvailableDshRoutes'
import { deviceSurfaceExtension } from '@extensions/device-surface'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { createAppShellSession } from './appShellSession'
import { AppRoutes } from './AppWorkspaceRoutes'
import { isPopoutWindowRuntime } from './appWindowIdentity'
import { useCurrentLocation } from './appLocation'
import { WeworkDevInstanceBadge } from './WeworkDevInstanceBadge'
const BROWSER_WORKSPACE_SCOPE_PREFIX = 'wework-workspace-'

function browserWorkspaceTabStorageScope(): string {
  if (!window.name.startsWith(BROWSER_WORKSPACE_SCOPE_PREFIX)) {
    window.name = `${BROWSER_WORKSPACE_SCOPE_PREFIX}${crypto.randomUUID()}`
  }
  return `browser:${window.name}`
}

const diagnostics = { createModelLoadingTrace, logModelLoading }
export function AppShell() {
  const { t } = useTranslation('common')
  const runnerUi = useMemo(() => ({ t, diagnostics }), [t])
  const { user } = useAuth()
  const connection = useCloudConnection()
  const { key } = resolveWorkbenchOwnership(connection, user)
  return (
    <RunnerUiContext.Provider value={runnerUi}>
      {user && <RunnerSelectionHost key={key} />}
      <AppShellContent />
    </RunnerUiContext.Provider>
  )
}

function AppShellContent() {
  const { t } = useTranslation('common')
  const dshContext = useDshClientContext()
  const appearanceContext = useOptionalAppearance()
  const workbenchBackground = appearanceContext?.appearance
    ? getWorkbenchBackground(appearanceContext.appearance, appearanceContext.resolvedMode)
    : null
  const hasWorkbenchBackground = Boolean(workbenchBackground?.imagePath)
  const registeredRoutes = useAvailableDshRoutes()
  const appPreferences = useAppPreferencesState()
  const telemetryEnabled = useTelemetryEnabled()
  const sessionConsent = useSessionTelemetryConsent()
  const { pathname: path, search } = useCurrentLocation()
  const assistantPreferenceFailed = path === '/stand-in' && appPreferences?.loadStatus === 'error'
  const { user, isLoading } = useAuth()
  const cloudConnection = useCloudConnection()
  const { key: ownershipKey } = resolveWorkbenchOwnership(cloudConnection, user)
  const [tabOwner, setTabOwner] = useState({
    key: ownershipKey,
    inheritedSearch: null as string | null,
  })
  if (tabOwner.key !== ownershipKey) {
    setTabOwner({ key: ownershipKey, inheritedSearch: path === '/todo' ? search : null })
  } else if (
    tabOwner.inheritedSearch !== null &&
    (path !== '/todo' || tabOwner.inheritedSearch !== search)
  ) {
    setTabOwner({ key: ownershipKey, inheritedSearch: null })
  }
  let tabSearch = search
  if (tabOwner.inheritedSearch === search && path === '/todo') {
    const params = new URLSearchParams(search)
    if (params.get('projectStore') !== 'local') {
      params.delete(workspaceTabParams.title)
      tabSearch = params.toString()
    }
  }
  const { activeAppKey, navigateToApp } = useChromeTabs(path)
  const openWeworkForAppshot = useCallback(() => navigateToApp('wework'), [navigateToApp])
  const isElectron = isElectronRuntime()
  const isDesktop = isDesktopRuntime()
  const isPopoutWindow = isPopoutWindowRuntime()
  const currentWindowLabel = isElectron ? getDesktopWindowLabel() : null
  const isMainWindow = currentWindowLabel === 'main'
  const isWorkspaceWindow = currentWindowLabel?.startsWith('workspace-') === true
  const isolatedWindow = isIsolatedSurfaceWindow()
  const localExecutorCloudInput = useMemo(() => {
    if (isPopoutWindow || isWorkspaceWindow || isolatedWindow) return undefined
    // The device stays registered to the direct login across temporary UI identities.
    if (cloudConnection.impersonation) return 'keep-registration' as const
    return {
      apiBaseUrl: cloudConnection.apiBaseUrl,
      backendUrl: cloudConnection.backendUrl,
      socketBaseUrl: cloudConnection.socketBaseUrl,
      isConnected: cloudConnection.isConnected,
      restorePluginScope:
        cloudConnection.credentialMode === 'desktop_refresh' &&
        (cloudConnection.status === 'restoring' ||
          cloudConnection.status === 'error' ||
          cloudConnection.status === 'connecting'),
      token: cloudConnection.token,
      user: cloudConnection.user,
      preferencesLoaded: appPreferences?.loaded ?? false,
    }
  }, [
    isPopoutWindow,
    isWorkspaceWindow,
    isolatedWindow,
    cloudConnection.apiBaseUrl,
    cloudConnection.backendUrl,
    cloudConnection.socketBaseUrl,
    cloudConnection.isConnected,
    cloudConnection.credentialMode,
    cloudConnection.impersonation,
    cloudConnection.status,
    cloudConnection.token,
    cloudConnection.user,
    appPreferences?.loaded,
  ])
  const cloudApiBaseUrl = cloudConnection.apiBaseUrl
  const cloudToken = cloudConnection.token
  const titlebarOverlaysContent = false
  const showChromeTitlebar = (isDesktop || isElectron) && !isPopoutWindow
  const isIsolatedSurface = isolatedWindow || deviceSurfaceExtension.isIsolatedSurface(path, search)
  const workspaceTabStorageScope = useMemo(
    () => (isElectron ? (currentWindowLabel ?? 'main') : browserWorkspaceTabStorageScope()),
    [currentWindowLabel, isElectron]
  )
  const workspaceTabLabels = useMemo(
    () => ({
      task: t('workbench.workspace_tab_task', '任务'),
      board: t('workbench.workspace_tab_board', '协作'),
      agent: t('workbench.workspace_tab_agent', 'Wegent'),
      auxiliary: t('workbench.workspace_tab_auxiliary', '工作区'),
      auxiliaryRoutes: {
        ...Object.fromEntries(
          registeredRoutes.map(route => [
            route.path,
            t(route.titleKey ?? route.id, route.title ?? route.label ?? route.id),
          ])
        ),
        [INTERACTIONS_PATH]: t('interactions.title', '待你处理'),
      },
    }),
    [registeredRoutes, t]
  )
  const fixedWorkspaceTabs = useMemo(
    () =>
      appPreferences?.loaded
        ? appPreferences.preferences.fixedWorkspaceTabs.flatMap(preference => {
            const belongsToCurrentWindow = isMainWindow
              ? !preference.windowLabel
              : preference.windowLabel === currentWindowLabel
            if (!belongsToCurrentWindow) return []
            if (preference.kind === 'smart_app') {
              if (!preference.installationId) return []
              return [
                createWorkspaceTab('auxiliary', workspaceTabLabels, {
                  id: preference.id,
                  title: preference.title ?? t('workbench.smart_apps_title', '智能工作台'),
                  contentRoute: harnessAppRoute(preference.installationId),
                  fixed: true,
                }),
              ]
            }
            return [
              createWorkspaceTab(preference.kind, workspaceTabLabels, {
                id: preference.id,
                ...(preference.title &&
                !(
                  preference.kind === 'board' &&
                  projectSpaceRefFromRoute(preference.contentRoute ?? '')?.projectStore ===
                    'backend'
                )
                  ? { title: preference.title }
                  : {}),
                ...(preference.contentRoute ? { contentRoute: preference.contentRoute } : {}),
                fixed: true,
              }),
            ]
          })
        : [],
    [appPreferences, currentWindowLabel, isMainWindow, t, workspaceTabLabels]
  )
  const startupWorkspaceTabId = useMemo(() => {
    if (!isMainWindow || !appPreferences?.loaded) return undefined
    const preferredId = appPreferences.preferences.startupWorkspaceTabId
    return fixedWorkspaceTabs.some(tab => tab.id === preferredId)
      ? preferredId
      : fixedWorkspaceTabs[0]?.id
  }, [appPreferences, fixedWorkspaceTabs, isMainWindow])
  const updateImNotificationPresence = useMemo(() => {
    if (!cloudApiBaseUrl || !cloudToken) return undefined
    return createRuntimeWorkApi(
      createHttpClient({
        baseUrl: cloudApiBaseUrl,
        getToken: () => cloudToken,
        redirectOnUnauthorized: false,
      })
    ).updateImNotificationPresence
  }, [cloudApiBaseUrl, cloudToken])
  const idleMaintenanceEligible =
    isMainWindow &&
    isElectron &&
    !isLoading &&
    Boolean(user) &&
    appPreferences?.loaded === true &&
    !isIsolatedSurface &&
    path !== '/login' &&
    path !== '/login/oidc'
  const reconnectKey = reconnectOwnershipKey(cloudConnection)
  const [appSession] = useState(createAppShellSession)
  const subscribeApp = useCallback(
    (listener: () => void) =>
      appSession.subscribe(listener, {
        ownershipKey,
        reconnectKey,
        telemetry: isIsolatedSurface
          ? undefined
          : {
              user: cloudConnection.user ?? user,
              isLoading,
              enabled: telemetryEnabled,
              explicitlyDisabled:
                sessionConsent === false ||
                (appPreferences?.loaded === true &&
                  appPreferences.preferences.telemetryConsentAsked === true &&
                  appPreferences.preferences.telemetryEnabled !== true),
              electronRuntime: isElectron,
              pathname: path,
              search,
              feature: registeredRoutes.find(route => route.path === path)?.telemetryFeature,
            },
        dshContext,
        t,
        isDesktop,
        isElectron,
        isMainWindow,
        isPopoutWindow,
        isIsolatedSurface,
        isLoading,
        path,
        assistantPreferenceFailed,
        idleMaintenanceEligible,
        imPresence: {
          enabled: isMainWindow && isElectron && cloudConnection.isConnected,
          scopeKey: ownershipKey,
          updatePresence: updateImNotificationPresence,
        },
      }),
    [
      appSession,
      ownershipKey,
      reconnectKey,
      cloudConnection.user,
      user,
      telemetryEnabled,
      sessionConsent,
      appPreferences,
      search,
      registeredRoutes,
      dshContext,
      t,
      isDesktop,
      isElectron,
      isMainWindow,
      isPopoutWindow,
      isIsolatedSurface,
      isLoading,
      path,
      assistantPreferenceFailed,
      idleMaintenanceEligible,
      cloudConnection.isConnected,
      updateImNotificationPresence,
    ]
  )
  const appSnapshot = useSyncExternalStore(
    subscribeApp,
    appSession.getSnapshot,
    appSession.getSnapshot
  )
  const workbenchStartupReady =
    appSnapshot.ownershipKey === ownershipKey && appSnapshot.workbenchStartupReady
  const setWorkbenchStartupReady = useCallback(
    (ready: boolean) => appSession.setWorkbenchStartupReady(ownershipKey, ready),
    [appSession, ownershipKey]
  )
  useDOMEvent<KeyboardEvent>('window', 'keydown', appSession.handleKeyDown, {
    enabled: isDesktop && !isPopoutWindow && !isolatedWindow,
    capture: true,
  })
  useDOMEvent<MouseEvent>('window', 'mouseup', appSession.handleMouseUp, {
    enabled: isDesktop && !isPopoutWindow && !isolatedWindow,
  })
  useDOMEvent(
    'window',
    KEYBINDINGS_CHANGED_EVENT,
    () => {
      void appSession.loadKeybindings()
    },
    { enabled: isDesktop && !isPopoutWindow && !isolatedWindow }
  )
  // No chrome on login/setup pages
  if (path === '/login' || path === '/login/oidc') {
    return <AppRoutes />
  }

  if (
    isLoading ||
    appSnapshot.ownershipKey !== ownershipKey ||
    (isMainWindow && !appPreferences?.loaded)
  ) {
    if (isPopoutWindow) {
      return <div className="h-dvh bg-transparent" />
    }
    return (
      <CodexHomeInitializer>
        <LocalRuntimeInitializer startupReady={false}>
          <div className="flex h-dvh flex-col" data-testid="workbench-startup">
            <MacOSTitleBarDragRegion className="h-10 shrink-0" />
            <LocalRuntimeNotice />
          </div>
        </LocalRuntimeInitializer>
      </CodexHomeInitializer>
    )
  }

  if (!user) {
    return <AppRoutes />
  }

  if (isIsolatedSurface) {
    const isolatedShell = (
      <div
        data-testid="app-shell"
        className="fixed inset-0 flex flex-col overflow-hidden bg-background"
      >
        <LocalRuntimeNotice />
        <div data-testid="app-route-host" className="min-h-0 flex-1 overflow-hidden">
          <AppRoutes />
        </div>
      </div>
    )
    return (
      <CodexHomeInitializer>
        <LocalRuntimeInitializer
          startupReady={workbenchStartupReady}
          cloudConnection={localExecutorCloudInput}
        >
          {isolatedShell}
        </LocalRuntimeInitializer>
      </CodexHomeInitializer>
    )
  }

  const { impersonation } = cloudConnection
  const identityLabel =
    impersonation &&
    t('impersonation.active', {
      actor: impersonation.actorName,
      target: cloudConnection.user?.user_name,
    })
  const identityControl = impersonation && (
    <div
      role="status"
      data-testid="impersonation-banner"
      className="electron-titlebar-interactive-region relative z-chrome mx-1 flex shrink-0 items-center gap-1 rounded-lg bg-muted text-sm text-text-primary"
    >
      <span className="sr-only">{identityLabel}</span>
      <span aria-hidden="true" className="flex min-w-0 items-center gap-2 pl-2 max-md:hidden">
        <ArrowLeftRight className="size-4 shrink-0 text-text-secondary" />
        <span className="max-w-[min(14vw,12rem)] truncate font-medium">
          {cloudConnection.user?.user_name}
        </span>
      </span>
      <Button
        variant="unstyled"
        aria-label={t('impersonation.exit')}
        tooltip={identityLabel}
        data-testid="impersonation-exit"
        onClick={impersonation.exit}
        className="flex h-7 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-sm hover:bg-text-primary/10"
      >
        <Undo2 aria-hidden="true" className="size-4" />
        <span className="max-lg:sr-only">{t('impersonation.exit')}</span>
      </Button>
    </div>
  )
  const shell = (
    <NotificationTaskSourceProvider key={ownershipKey}>
      <WorkspaceTabsProvider
        pathname={path}
        search={tabSearch}
        storageScope={
          isMainWindow ? `${workspaceTabStorageScope}:${ownershipKey}` : workspaceTabStorageScope
        }
        labels={workspaceTabLabels}
        fixedTabs={fixedWorkspaceTabs}
        startupTabId={startupWorkspaceTabId}
        restoreSessionTabs={!isMainWindow}
      >
        <RuntimeInteractionsProvider accountKey={ownershipKey}>
          <WorkspaceAssignmentProvider enabled={showChromeTitlebar}>
            <div
              data-testid="app-shell"
              className={cn(
                'workspace-shell',
                isDesktop ? 'fixed inset-0' : 'h-dvh',
                isPopoutWindow
                  ? 'overflow-visible bg-transparent'
                  : isWorkspaceWindow
                    ? 'overflow-hidden bg-[rgb(var(--color-titlebar))]'
                    : hasWorkbenchBackground
                      ? 'overflow-hidden bg-transparent'
                      : 'overflow-hidden bg-surface',
                titlebarOverlaysContent ? 'relative' : 'flex flex-col'
              )}
            >
              {showChromeTitlebar ? (
                <ChromeTitlebar
                  identityControl={identityControl}
                  showWorkspacePortals={activeAppKey !== 'wework'}
                />
              ) : (
                identityControl && (
                  <div className="absolute right-2 top-2 z-chrome">{identityControl}</div>
                )
              )}
              {isDesktop && !isPopoutWindow && !isWorkspaceWindow ? (
                <RuntimeTaskCloseGuard />
              ) : null}
              <CloudModelCatalogSyncDialogHost />
              <WorkbenchStatusLayout enabled={showChromeTitlebar} ready={workbenchStartupReady}>
                <div
                  data-testid="app-route-host"
                  className={cn(
                    'workspace-route-host relative min-h-0',
                    isPopoutWindow ? 'overflow-visible' : 'overflow-hidden',
                    titlebarOverlaysContent ? 'h-full' : 'flex-1'
                  )}
                >
                  <span aria-hidden="true" className="workspace-view-indicator" />
                  <AppRoutes
                    onWorkbenchStartupReadyChange={setWorkbenchStartupReady}
                    onOpenWeworkForAppshot={isDesktop ? openWeworkForAppshot : undefined}
                  />
                </div>
              </WorkbenchStatusLayout>
              {!isPopoutWindow && <WeworkDevInstanceBadge />}
              {!isPopoutWindow && !isWorkspaceWindow && <RuntimeInteractionNotice />}
              {isElectron && !isPopoutWindow && !isWorkspaceWindow && (
                <BrowserAgentApprovalNotice />
              )}
              {isElectron && !isPopoutWindow && !isWorkspaceWindow && <PluginPythonRuntimeNotice />}
            </div>
          </WorkspaceAssignmentProvider>
        </RuntimeInteractionsProvider>
      </WorkspaceTabsProvider>
    </NotificationTaskSourceProvider>
  )

  if (isPopoutWindow) {
    return shell
  }

  return (
    <CodexHomeInitializer>
      <LocalRuntimeInitializer
        startupReady={workbenchStartupReady}
        cloudConnection={localExecutorCloudInput}
      >
        {shell}
      </LocalRuntimeInitializer>
    </CodexHomeInitializer>
  )
}
