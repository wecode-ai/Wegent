import {
  PREVIEW_SCHEME,
  registerWorkspacePreview,
  serveWorkspacePreview,
} from './host/workspace-preview.js'
import { installDevicePermissions } from './host/browser-device-permissions.js'
import { TEMPORARY_WEGENT_PREFIX } from './shared/browser-open-target.js'
import { ModelConfigurationStore } from './host/model-configuration-store.js'
import { ModelRuntimeRequest } from './host/model-runtime-request.js'
import { CloudModelRuntime } from './host/cloud-model-runtime.js'
import {
  LOCAL_PROXY_SETTINGS_STORAGE_KEY,
  storedLocalProxyConfig,
  normalizeLocalProxyUrl,
} from './shared/local-proxy-config.js'
import { readNativeDialogCopy } from './host/native-dialog-copy.js'
import {
  approveTemporaryConnectionPackage,
  listTemporaryConnectionApprovals,
  prepareConnectionPluginPackage,
  restoreTemporaryConnectionPackage,
  revokeTemporaryConnectionApproval,
  saveTemporaryConnectionApproval,
} from './host/connection-plugin-package.js'
import { confirmCoreDshPluginInstall } from './host/core-dsh-plugin-approval.js'
import './host/process-output-bootstrap.js'
import { MCP_APP_SCHEME } from './host/mcp-app-documents.js'
import { McpAppRuntime } from './host/mcp-app-runtime.js'
import {
  readCloudConnection,
  requireCloudCredentialOwner,
} from './host/cloud-connection-profile.js'
import { settleMcpAppCleanup } from './host/mcp-app-sessions.js'
import { SchemeQueue } from './host/scheme-queue.js'
import { RuntimeDiagnosticsLog } from './host/runtime-diagnostics-log.js'
import { buildStartupDiagnostics, type StartupFailureSnapshot } from './host/startup-diagnostics.js'
import { startupFailureSnapshot } from './host/startup-failure.js'
import {
  clickStartupSplash,
  inspectStartupSplash,
  observeStartupSplash,
} from './host/startup-splash-verification.js'
import { mainProcessLog } from './host/main-process-log.js'
import { desktopE2EStartupTiming, StartupProgressReporter } from './host/startup-progress.js'
import { recordReleaseDiagnostic } from './runtime/release-diagnostics.js'
import { rendererConsoleDiagnostic } from './host/renderer-console-diagnostic.js'
import { traceShutdownStep } from './runtime/shutdown-diagnostics.js'
import { startE2EFilesystemTrace } from './host/e2e-filesystem-trace.js'
import { installE2ERendererCpuProfiling } from './host/e2e-renderer-cpu-profile.js'
import { VerificationDevtools } from './host/verification-devtools.js'

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
  Tray,
  webContents,
  type MenuItemConstructorOptions,
  type OpenDialogOptions,
  type Session,
  type WebContents,
} from 'electron'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { homedir, release } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  captureWebContentsDataUrl,
  createElectronCapabilityRouter,
  WEWORK_WORKBENCH_PRINCIPAL,
  createWorkbenchCapabilityRouter,
} from './host/electron-capabilities.js'
import { HostPipeServer } from './host/host-pipe.js'
import { DesktopHostEventBroker } from './host/desktop-host-events.js'
import { StartupTelemetryLifecycle, StartupTelemetrySuccessGate } from './host/startup-telemetry.js'
import { requiresMacosQuitWorkaround } from './host/macos-quit-workaround.mjs'
import { RendererHealthService } from './host/renderer-health.js'
import { RendererStartupLoader } from './host/renderer-startup-loader.js'
import { SmartAppManager, type SmartAppRuntimeHost } from './host/smart-app-manager.js'
import { resolveDownloadsDirectory } from './host/downloads-directory.js'
import { DownloadTargetPolicy } from './host/download-target-policy.js'
import { SystemSleepController } from './host/system-sleep-controller.js'
import { ModelDiagnosticsServer } from './host/model-diagnostics-server.js'
import { PreferencesStore } from './host/preferences-store.js'
import { DesktopAppearanceController } from './host/appearance-theme.js'
import { normalizeAppearanceThemeSnapshot } from './host/appearance-theme-contract.js'
import {
  DesktopPreferencesController,
  resolveAppshotsShortcut,
  resolvePopoutShortcut,
} from './host/desktop-preferences-controller.js'
import { PerformanceRecorder } from './host/performance-recorder.js'
import { normalizeWorkbenchMode } from './runtime/workbench-mode.js'
import type { RendererStorageStore } from './host/renderer-storage-store.js'
import { developmentCloudDirectory, DevelopmentPreferencesStore } from './host/development-cloud.js'
import { createDesktopRendererStorage } from './host/desktop-renderer-storage.js'
import { OpenAiCatalogStore } from './host/openai-catalog-store.js'
import {
  EMBEDDED_BROWSER_PARTITION,
  EMBEDDED_BROWSER_ROUTE_HOST_SEPARATOR,
  EMBEDDED_BROWSER_ROUTE_PARTITION_PREFIX,
  EmbeddedBrowserManager,
} from './host/embedded-browser-manager.js'
import { BrowserPasswords } from './host/browser-passwords.js'
import { EmbeddedBrowserBridge } from './host/embedded-browser-bridge.js'
import { LiveProcessDiagnostics } from './host/live-process-diagnostics.js'
import { LiveRendererDiagnostics } from './host/live-renderer-diagnostics.js'
import { requestWorkbenchService } from './host/workbench-service-request.js'
import { publishPreferences, workbenchSettings } from './host/workbench-settings.js'
import { WeworkDesktopControlBridge } from './host/wework-desktop-control-bridge.js'
import { completeE2ERuntimeControl } from './host/e2e-runtime-request.js'
import {
  dshBrowserAuthenticationCookies,
  dshBrowserRequestHeaders,
} from './runtime/dsh-browser-auth.js'
import { ComputerUseService } from './host/computer-use-service.js'
import { ComputerUseGuide } from './host/computer-use-guide.js'
import { ComputerUsePanel } from './host/computer-use-panel.js'
import { ComputerUsePreview } from './host/computer-use-preview.js'
import { AppshotsService } from './host/appshots-service.js'
import { restoreComputerUseAfterStartup } from './host/computer-use-startup.js'
import { materializeBundledRuntimes } from './runtime/bundled-runtime-materializer.js'
import { waitForRendererSelector } from './host/renderer-readiness.js'
import { captureProcessExplorerWindowSnapshot } from './host/process-explorer-window-snapshot.js'
import { setE2EWindowSize } from './host/e2e-window-size.js'
import { recoverExternallyRevealedWindow } from './host/window-external-reveal.js'
import { desktopWindowFrameOptions, startupWindowLayout } from './host/window-layout.js'
import { MainWindowStateController } from './host/main-window-state.js'
import { prepareStartupMainWindow } from './host/startup-window-handoff.js'
import {
  POPOUT_WINDOW_SIZES,
  popoutWindowBounds,
  type PopoutWindowMode,
} from './host/popout-window-layout.js'
import {
  createPrimaryDshLifecycle,
  presentWindow,
  presentWorkbenchWindow,
  registerApplicationActivation,
  setWindowActivationDiagnostics,
} from './host/window-presentation.js'
import { createWindowActivationDiagnostics } from './host/window-activation-diagnostics.js'
import { handlePopoutWindowInput } from './host/popout-window-shortcuts.js'
import { createProcessExplorerFixture } from './host/process-explorer-fixture.js'
import { createWeworkProcessExplorerService } from './host/process-explorer-service.js'
import { DesktopRuntime } from './runtime/desktop-runtime.js'
import { detectCoreDshStartupPluginFailure } from './host/core-dsh-startup-failure.js'
import { startStartupMaintenance } from './host/startup-tasks.js'
import { prepareDevelopmentHistory } from './runtime/development-history-migration.js'
import { confirmFeedback } from './host/feedback-confirmation.js'
import { captureFeedbackScreenshot } from './host/feedback-screenshot.js'
import { acceptsBundle, FeedbackChannel } from './host/feedback-channel.js'
import { FeedbackBundleManager } from './host/feedback-bundle-manager.js'
import {
  createStartupReadyHandler,
  resolveStartupSplashHoldMs,
  resolveStartupSplashTheme,
  StartupSplash,
  startupSplashBlocksMainWindowActivation,
  type StartupSplashTheme,
} from './host/startup-splash.js'
import { assertStartupRecoverySender, StartupRecoveryService } from './host/startup-recovery.js'
import {
  focusStartupRecoveryIfActive,
  showStartupRecovery,
} from './host/startup-recovery-window.js'
import { clearStartupRuntimeFiles, clearStartupUserFiles } from './host/startup-recovery-files.js'
import { activateTrayAction, ElectronTrayManager, type TrayAction } from './host/tray-manager.js'
import { createTrayIcon, trayIconFilename } from './host/tray-icon.js'
import { trayGuidForApplicationId } from './host/tray-guid.js'
import { openApplicationLogDirectory } from './host/application-log-directory.js'
import { TrayNativeStatusController } from './host/tray-native-status.js'
import { WindowClosePolicy, type WindowCloseDecision } from './host/window-close-policy.js'
import {
  ApplicationMenu,
  APPLICATION_MENU_ACTIONS,
  EMPTY_APPLICATION_MENU_CAPABILITIES,
  type ApplicationMenuAction,
  type ApplicationMenuCapabilityState,
} from './host/application-menu.js'
import { AppUpdateService } from './host/app-update-service.js'
import { atomicReleaseWrite, ReleaseStore } from './runtime/release-store.js'
import { LocalJsonReadError } from './runtime/local-json.js'
import {
  acknowledgeWindowsInstallation,
  pendingWindowsInstallation,
  prepareWindowsInstallationProfile,
  windowsInstallationId,
} from './runtime/windows-release-installation.js'
import { settleReleaseBeforeStartup } from './runtime/release-startup-recovery.js'
import {
  confirmStartupDataRestore,
  showStartupRollback,
  showUnreadablePreferences,
} from './host/startup-notices.js'
import { ApplicationShutdownCoordinator } from './host/application-shutdown.js'
import { AppUpdateLogger } from './host/app-update-logger.js'
import { CloudCredentialError, CloudCredentialService } from './host/cloud-credential-service.js'
import { PluginNativeAuthorization } from './host/plugin-native-authorization.js'
import { cloudFetch } from './host/cloud-http.js'
import { installE2eDshReleaseRedirect } from './host/e2e-dsh-release-redirect.js'
import { cleanupStaleTemporaryImages, installContextMenu } from './host/image-context-actions.js'
import { resolveSystemProxy } from './host/system-proxy.js'
import { SystemResumeBridge } from './host/system-resume-bridge.js'
import {
  prepareDesktopComponents,
  bundledComponentDirectory,
  bundledPluginsCacheDirectory,
  type DesktopComponentUpdateController,
  type PreparedDesktopComponents,
} from './runtime/desktop-components.js'
import {
  prepareElectronNodeRuntime,
  resolveConfiguredNodePath,
  type ElectronNodeRuntime,
} from './runtime/electron-node-runtime.js'
import { PythonRuntimeManager } from './runtime/python-runtime.js'
import { isolateDevelopmentEnvironment } from './runtime/development-isolation.js'
import { desktopInstanceMayStart } from './runtime/plugin-development-command.js'
import {
  fetchPythonRuntimeDownloads,
  fetchParentPythonRuntimeDownloads,
  PythonRuntimeLoginRequiredError,
} from './runtime/python-runtime-downloads.js'
import type { BrandRuntimeMetadata } from './runtime/brand-runtime-environment.js'
import {
  prepareWorkbenchEnvironment,
  resolveWorkbenchExecutorHome,
  resolveWorkbenchPaths,
  resolveWorkbenchUserData,
} from './runtime/workbench-environment.js'
import { desktopE2EApplicationName } from './host/e2e-application-name.js'
import { initializeWorkbenchDesktopData } from './runtime/workbench-desktop-startup.js'
import { assertExecutorWorkbenchCompatibility } from './runtime/workbench-executor-schema.js'
import { desktopE2EWindowOptions, keepDesktopE2EInBackground } from './host/e2e-window-policy.js'
import {
  applyWorkbenchBackgroundPolicy,
  workbenchBackgroundThrottling,
} from './host/window-background-policy.js'
import { redactLog, runtimeLogFlushIntervalMs } from './runtime/rotating-log.js'
import { GlobalShortcutController } from './host/global-shortcut-controller.js'
import {
  isTrustedIsolatedSurfaceAttachment,
  loadE2eIsolatedSurfacePolicies,
  loadTrustedIsolatedSurfacePolicies,
} from './host/isolated-surface-security.js'
import { resolveDshAppRoute } from './host/dsh-app-route.js'
import { SmartAppWindows } from './host/smart-app-windows.js'
import { BrowserAnnotationController } from './host/browser-annotation-controller.js'
import { LogRetentionService, type LogCleanupResult } from './runtime/log-retention.js'
import {
  PluginDevelopmentManager,
  pluginDevelopmentElectronArguments,
} from './runtime/plugin-development-manager.js'
import { PluginDevelopmentChildRuntime } from './runtime/plugin-development-child-runtime.js'
import {
  canReplaceWeworkCli,
  installWeworkCli,
  shouldInstallUserWeworkCli,
} from './runtime/wework-cli-installer.js'
import {
  parseLocalWorkspaceOpenRequest,
  type LocalWorkspaceOpenRequest,
} from './runtime/local-workspace-cli.js'
import { SecureValueStore } from './host/secure-value-store.js'
import { protectedCredentialDirectory } from './host/credential-storage-paths.js'
import { resolveDevelopmentDockIdentity } from './host/development-dock-identity.js'
import { installedMacosReleaseResources } from './runtime/macos-release-installation.js'
import { syncDockBadge } from './host/dock-badge.js'
import { isEffectivePackagedApplication } from './host/application-packaging-mode.js'
import { releaseActivationPending } from './release-bootstrap.js'
import { createWeworkSyncAccountAccess, requestWeworkSync } from './host/wework-sync-request.js'
import { createPortableHistoryReader } from './host/portable-history.js'
import { fixedWorkspaceWindowDescriptors } from './host/fixed-workspace-window-restore.js'

protocol.registerSchemesAsPrivileged([
  {
    scheme: PREVIEW_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: MCP_APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
])
applyWorkbenchBackgroundPolicy(process.platform, app.commandLine)

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageMetadata = createRequire(import.meta.url)('../package.json') as {
  name: string
  weworkAppId?: string
  weworkProductName?: string
  weworkUpdateBaseUrl?: string
  weworkDataSchema?: number
  weworkReadableDataSchemas?: number[]
} & BrandRuntimeMetadata
if (packageMetadata.weworkProductName?.trim())
  app.setName(
    desktopE2EApplicationName(
      packageMetadata.weworkProductName.trim(),
      process.env,
      process.platform
    )
  )
const packagedApplication = isEffectivePackagedApplication(app.isPackaged, process.env)
isolateDevelopmentEnvironment(process.env, {
  packaged: packagedApplication,
  packageRoot,
  appData: app.getPath('appData'),
  homeDirectory: process.env.HOME?.trim() || app.getPath('home'),
})
const dshPreloadPath = resolve(packageRoot, 'dist/dsh-preload.cjs')

function workbenchWebPreferences(): Electron.WebPreferences {
  return {
    backgroundThrottling: workbenchBackgroundThrottling(process.platform),
    preload: dshPreloadPath,
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webviewTag: true,
    // The loaded workbench already uses about 60 MiB. Start near that size
    // and let V8 adapt as conversations grow, with one marking worker.
    // One proactive pass still reclaims discarded conversations.
    additionalArguments: [
      '--js-flags=--initial-old-space-size=64 --memory-reducer-gc-count=1 --concurrent-marking-max-worker-num=1',
    ],
  }
}

const startupSplashPreloadPath = resolve(packageRoot, 'dist/startup-splash-preload.cjs')
const browserAnnotationPreloadPath = resolve(packageRoot, 'dist/browser-annotation-preload.cjs')
const isolatedSurfacePreloadPath = resolve(packageRoot, 'dist/isolated-surface-preload.cjs')
const isolatedSurfacePolicies = [
  ...loadTrustedIsolatedSurfacePolicies(resolve(packageRoot, 'dist/isolated-surfaces.json')),
  ...loadE2eIsolatedSurfacePolicies(process.env),
]
const developmentResourcesRoot = resolve(packageRoot, '..', 'resources')
const execFileAsync = promisify(execFile)
const keepE2EWindowInBackground = keepDesktopE2EInBackground(process.env, process.platform)
const updateBaseUrl =
  process.env.WEWORK_UPDATE_BASE_URL?.trim() ||
  packageMetadata.weworkUpdateBaseUrl?.trim() ||
  'https://github.com/wecode-ai/Wegent/releases/download/wework-updater'
const applicationId =
  process.env.WEWORK_APP_IDENTIFIER?.trim() ||
  packageMetadata.weworkAppId?.trim() ||
  'io.wecode.wework'
const developmentDockIdentity = resolveDevelopmentDockIdentity(process.env)
const startupStartedAt = performance.now()
const pluginDevelopmentInstance = process.env.WEWORK_INSTANCE_MODE === 'core-dsh-plugin-development'
const pythonRuntimeEnabled = process.env.WEWORK_E2E_DISABLE_PYTHON_BOOTSTRAP !== '1'
const pluginDevelopmentCommand = commandLineValue(
  process.argv,
  '--wework-plugin-development-command'
)
const startupWorkspaceOpenRequest = parseLocalWorkspaceOpenRequest(process.argv)

if (developmentDockIdentity) process.title = developmentDockIdentity.displayName

function logStartupStep(
  step: string,
  status: 'started' | 'completed' | 'failed',
  details: Record<string, unknown> = {}
): void {
  recordReleaseDiagnostic('startup-step', {
    step,
    status,
    elapsedMs: Math.round(performance.now() - startupStartedAt),
    errorType: details.errorType,
  })
  console.info('[startup]', {
    step,
    status,
    elapsedMs: Math.round(performance.now() - startupStartedAt),
    ...details,
  })
}

function commandLineValue(argv: string[], name: string): string | null {
  const index = argv.lastIndexOf(name)
  const value = index >= 0 ? argv[index + 1]?.trim() : ''
  return value || null
}

const configuredUserDataPath = process.env.WEWORK_USER_DATA_DIR?.trim()
const realModelProfile =
  process.env.VITE_WEWORK_E2E === 'true' &&
  process.env.WEWORK_E2E_CONTROL_URL &&
  configuredUserDataPath
    ? process.env.WEWORK_E2E_REAL_MODEL_PROFILE?.trim()
    : undefined
const userDataPath = packagedApplication
  ? resolveWorkbenchUserData({
      environment: process.env,
      metadata: packageMetadata,
      homeDirectory: app.getPath('home'),
    })
  : resolve(configuredUserDataPath || join(app.getPath('appData'), applicationId))
const hasSingleInstanceLock = desktopInstanceMayStart(
  app,
  initializeWorkbenchDesktopData(
    app,
    userDataPath,
    { pluginDevelopmentCommand, workspaceOpenRequest: startupWorkspaceOpenRequest },
    packagedApplication && !configuredUserDataPath && process.platform === 'darwin'
      ? join(dirname(userDataPath), 'electron-logs')
      : undefined
  ),
  pluginDevelopmentCommand
)

let mainWindow: BrowserWindow | null = null
let mainWindowState: MainWindowStateController | null = null
let startupSplashWindow: BrowserWindow | null = null
void mainProcessLog.setPath(join(app.getPath('logs'), 'wework-main.log')).catch(error => {
  console.warn('[logs] failed to open main process log', error)
})
const workspaceWindows = new Map<string, BrowserWindow>()
const smartAppWindows = new SmartAppWindows((owner, id, views) => {
  const target = webContents.fromId(owner)
  if (!target || target.isDestroyed()) return
  try {
    target.send('window:smart-app-stopped', id, views)
  } catch (error) {
    console.error('[workspace-window] Failed to deliver Smart app stop', error)
  }
})
const mcpAppCleanups = new Set<() => Promise<void>>()
let mcpAppRuntime: McpAppRuntime | null = null
let cloudModelRuntime: CloudModelRuntime | null = null
const dshWindowLabels = new Map<number, string>()
const ISOLATED_SURFACE_WINDOW_LABEL = 'isolated-surface'
let applicationMenu: ApplicationMenu | null = null
let nativeDialogLanguage: string | undefined
let lastFocusedWorkbenchWindow: BrowserWindow | null = null
const menuCapabilities = new Map<string, ApplicationMenuCapabilityState>()
let primaryDshLoaded = false
const { load: loadPrimaryDshView, restart: restartPrimaryCoreDsh } = createPrimaryDshLifecycle(
  loadPrimaryDshDocument,
  runPrimaryCoreDshRestart
)
let primaryDshConfigured = false
let desktopRuntime: DesktopRuntime | null = null
let smartApps: SmartAppManager | null = null
let embeddedBrowser: EmbeddedBrowserManager | null = null
let embeddedBrowserBridge: EmbeddedBrowserBridge | null = null
let desktopControlBridge: WeworkDesktopControlBridge | null = null
let browserAnnotations: BrowserAnnotationController | null = null
let computerUse: ComputerUseService | null = null
let appshots: AppshotsService | null = null
let systemDragWindow: BrowserWindow | null = null
let pendingSystemDragWindow: BrowserWindow | null = null
let systemDragWindowCreationPromise: Promise<BrowserWindow> | null = null
let popoutWindow: BrowserWindow | null = null
let popoutWindowCreationPromise: Promise<BrowserWindow> | null = null
let popoutWindowReadyPromise: Promise<void> | null = null
let popoutWindowMode: PopoutWindowMode = 'composer'
let processExplorerWindow: BrowserWindow | null = null
const desktopAppearance = new DesktopAppearanceController({
  nativeTheme,
  windows: () => [mainWindow, processExplorerWindow, ...workspaceWindows.values()],
})
const desktopDownloadPolicy = new DownloadTargetPolicy({
  defaultDownloadsDirectory: () => downloadsDirectory(),
  onDownloadCompleted: savePath => {
    if (process.platform === 'darwin') app.dock?.downloadFinished(savePath)
  },
  onDirectoryWarning: (message, error) => console.warn(message, error),
})
let popoutShortcut: GlobalShortcutController | null = null
let systemDragContext: { conversationTitle: string | null } = { conversationTitle: null }
let systemDragPresentationSequence = 0
let systemDragPresentationId: number | null = null
let systemDragPresentedAt = 0
let systemDragPresentationRequested = false
const currentSystemDragContext = () => ({
  ...systemDragContext,
  presentationId: systemDragPresentationId,
})
const publishSystemDragContext = () =>
  desktopHostEvents.publish('systemDrag.context', currentSystemDragContext())
let pendingSystemDrops: Array<{
  action: 'new-chat' | 'follow-up' | 'stash'
  text: string | null
  paths: string[]
}> = []
let runtimeError: string | null = null
let runtimePhase: 'initializing' | 'ready' | 'failed' = 'initializing'
let runtimeStartPromise: Promise<void> | null = null
let computerUseStartupScheduled = false
let electronNodeRuntimePromise: Promise<ElectronNodeRuntime> | null = null
let pythonRuntimeManagerPromise: Promise<PythonRuntimeManager> | null = null
let quitting = false
const applicationShutdown = new ApplicationShutdownCoordinator({
  cancelStartupPresentation: () => {
    rendererStartupReady.cancel()
    presentStartupWindow.cancel()
  },
  stopServices: () => traceShutdownStep('application', shutdown),
  closeStartupSplash: async () => {
    // Native quit must close the startup splash explicitly so its close guard
    // cannot block app.quit() after recovery kept the splash open.
    await traceShutdownStep('startup-splash', () => startupSplash?.close())
  },
  closeLocalStores,
  awaitReleaseConfirmation: () => releaseConfirmation,
  onError: error =>
    console.error('[shutdown] failed to stop desktop services or flush stores', error),
  onStateChange: state => {
    quitting = state.isShuttingDown
  },
})
const isShuttingDown = (): boolean => applicationShutdown.isShuttingDown
let dockVisible = true
let e2eForegroundActivationAllowed = false

const windowActivationDiagnostics = createWindowActivationDiagnostics({
  isAppActive: () => app.isActive(),
  isDockVisible: () => dockVisible,
})
setWindowActivationDiagnostics(windowActivationDiagnostics)

/** Enable/disable the window-activation diagnostics from the persisted preference. */
function applyWindowActivationDiagnosticsPreference(preferences: Record<string, unknown>): void {
  if (preferences.windowActivationDiagnosticsEnabled === true) {
    windowActivationDiagnostics.enable()
  } else {
    windowActivationDiagnostics.disable()
  }
}
let preferences: PreferencesStore | null = null
let modelDiagnosticsServer: ModelDiagnosticsServer | null = null
let desktopPreferences: DesktopPreferencesController | null = null
let performanceRecorder: PerformanceRecorder | null = null
let rendererStorage: RendererStorageStore | null = null
const openAiCatalog = new OpenAiCatalogStore(app.getPath('userData'))
let cloudCredentials: CloudCredentialService | null = null
let portableHistory: ReturnType<typeof createPortableHistoryReader> | null = null
let portableAccountEpoch = 0
let portableCredentialWrites = 0
const pluginNativeAuthorization = new PluginNativeAuthorization(
  requiredCloudCredentials,
  (method, params) =>
    desktopRuntime
      ? desktopRuntime.requestExecutor(method, params)
      : Promise.reject(new Error('Desktop runtime is unavailable'))
)
let windowClosePolicy: WindowClosePolicy | null = null
let startupSplash: StartupSplash | null = null
let startupSplashObserver: ReturnType<typeof observeStartupSplash> | null = null
let startupRecovery: StartupRecoveryService | null = null
let lastStartupFailure: StartupFailureSnapshot | null = null
const startupTiming = desktopE2EStartupTiming(process.env)
const startupProgress = new StartupProgressReporter(
  update => {
    logStartupStep('startup-progress', update.completed ? 'completed' : 'started', {
      stage: update.stage.id,
      index: update.index,
    })
    startupSplash?.updateProgress(update)
  },
  Date.now,
  startupTiming
)
let startupRuntimeEnvironment: NodeJS.ProcessEnv | null = null
let componentUpdates: DesktopComponentUpdateController | null = null
let desktopComponentsPromise: Promise<PreparedDesktopComponents> | null = null
let pluginDevelopment: PluginDevelopmentManager | null = null
const pluginDevelopmentChildRuntime =
  pluginDevelopmentInstance &&
  process.env.WEWORK_PLUGIN_DEVELOPMENT_STATE_PATH?.trim() &&
  process.env.WEWORK_PLUGIN_DEVELOPMENT_ROOT?.trim()
    ? new PluginDevelopmentChildRuntime({
        statePath: process.env.WEWORK_PLUGIN_DEVELOPMENT_STATE_PATH.trim(),
        sourceRoot: process.env.WEWORK_PLUGIN_DEVELOPMENT_ROOT.trim(),
        focus: reactivateMainWindow,
        openDevTools: () =>
          mainWindow?.webContents.openDevTools({ mode: 'detach', activate: true }),
        restartCoreDsh: restartPrimaryCoreDsh,
        resumePythonAfterLogin: async () => {
          await pythonRuntimeManagerPromise?.then(runtime => runtime.resumeAfterLogin())
        },
        requestStop: () => requestApplicationShutdown(() => app.quit()),
        getCoreDshPid: () => desktopRuntime?.diagnostics().coreDshPid ?? null,
        isShuttingDown: () => isShuttingDown() || !desktopRuntime,
      })
    : null
let trayManager: ElectronTrayManager<Electron.Menu | null, Tray> | null = null
let pendingTrayState:
  | Parameters<ElectronTrayManager<Electron.Menu | null, Tray>['setState']>[0]
  | null = null
let trayNativeStatus: TrayNativeStatusController | null = null
const desktopHostEvents = new DesktopHostEventBroker()
const releaseStore = new ReleaseStore(join(app.getPath('userData'), 'releases'))
let windowsInstallation: string | null = null
let recoveryTrial: string | null = null
let startupDataFailure: LocalJsonReadError | null = null
let releaseConfirmation: Promise<void> | undefined
const startupTelemetry = new StartupTelemetryLifecycle({
  id: randomUUID(),
  now: () => performance.now(),
  publish: (type, payload) => {
    desktopHostEvents.publish(type, payload)
    if (type === 'startup.succeeded') {
      releaseConfirmation = confirmRunningRelease().catch(error =>
        console.error('[release] failed to confirm startup', error)
      )
    }
  },
})
const startupTelemetrySuccess = new StartupTelemetrySuccessGate(startupTelemetry)
startupTelemetry.start()
const pendingSchemes = new SchemeQueue()
process.argv.forEach(value => pendingSchemes.enqueue(value))

function queueScheme(url: string): void {
  if (!pendingSchemes.enqueue(url)) return
  desktopHostEvents.publish('wework-scheme-requested', {})
}

function openSchemeInMainWindow(url: string): void {
  queueScheme(url)
  void reactivateMainWindow().catch(error => {
    console.error('[navigation] failed to activate main window for scheme navigation', error)
  })
}

app.on('open-url', (event, url) => {
  event.preventDefault()
  queueScheme(url)
  windowActivationDiagnostics.recordPresentRequest('open-url', 'main')
  if (mainWindow?.isMinimized()) mainWindow.restore()
  mainWindow?.show()
  mainWindow?.focus()
})

if (packagedApplication && !pluginDevelopmentInstance && !process.env.WEWORK_E2E_CONTROL_URL) {
  app.setAsDefaultProtocolClient('wework')
}
const pendingWorkspaceOpenRequests: LocalWorkspaceOpenRequest[] = startupWorkspaceOpenRequest
  ? [startupWorkspaceOpenRequest]
  : []
const pendingEmbeddedBrowserAttachments = new Map<
  number,
  Array<
    | { kind: 'browser'; label: string; partition: Session }
    | { kind: 'isolated-surface'; partition: Session }
  >
>()
const rendererHealth = new RendererHealthService()
const rendererStartupLoader = new RendererStartupLoader()
const systemSleep = new SystemSleepController()
const appUpdateLogger = new AppUpdateLogger(join(app.getPath('logs'), 'app-update.log'))
const runtimeDiagnosticsLog = new RuntimeDiagnosticsLog(
  join(app.getPath('logs'), 'runtime-launch.log')
)
const executorTransportDiagnosticsLog = new RuntimeDiagnosticsLog(
  join(app.getPath('logs'), 'executor-transport.log'),
  '[Wework] Executor transport diagnostic ',
  { flushIntervalMs: runtimeLogFlushIntervalMs() }
)
const electronHostDiagnosticsLog = new RuntimeDiagnosticsLog(
  join(app.getPath('logs'), 'electron-host-transport.log'),
  '[Wework] Electron host diagnostic '
)
const smartAppDiagnosticsLog = new RuntimeDiagnosticsLog(
  join(app.getPath('logs'), 'smart-app-launch.log'),
  '[Wework] Smart app launch diagnostic '
)
const conversationSearchDiagnosticsLog = new RuntimeDiagnosticsLog(
  join(app.getPath('logs'), 'conversation-search.log'),
  '[Wework] Conversation search diagnostic '
)
const localWorkspaceCatalogLog = new RuntimeDiagnosticsLog(
  join(app.getPath('logs'), 'local-workspace-catalog.log'),
  '[Wework] Local workspace catalog '
)
app.on('web-contents-created', (_event, contents) => {
  if (process.platform === 'linux' && process.env.VITE_WEWORK_E2E === 'true') {
    contents.on('before-mouse-event', (_event, mouse) => {
      if (mouse.type !== 'mouseMove' && mouse.type !== 'mouseDown' && mouse.type !== 'mouseUp')
        return
      console.info(
        '[desktop-e2e-native-pointer] ' +
          JSON.stringify({
            webContentsId: contents.id,
            target: contents.getType(),
            type: mouse.type,
            x: mouse.x,
            y: mouse.y,
            globalX: mouse.globalX,
            globalY: mouse.globalY,
            timestamp: Date.now(),
          })
      )
    })
  }
  const logLoadEvent = (event: string) => () => {
    const address = contents.getURL()
    const route =
      process.env.VITE_WEWORK_E2E === 'true' && URL.canParse(address) ? new URL(address) : null
    console.info('[renderer-load]', {
      event,
      webContentsId: contents.id,
      ...(route?.pathname.startsWith('/wework/app')
        ? {
            pathname: route.pathname,
            projectId: route.searchParams.get('projectId'),
            hasIssueFocus: route.searchParams.has('focusRequest'),
            projectStore: route.searchParams.get('projectStore'),
            workspaceTab: route.searchParams.get('workspaceTab'),
          }
        : {}),
    })
  }
  if (process.env.VITE_WEWORK_E2E === 'true')
    contents.on('did-navigate-in-page', logLoadEvent('did-navigate-in-page'))
  contents.on('did-start-loading', logLoadEvent('did-start-loading'))
  contents.on('dom-ready', logLoadEvent('dom-ready'))
  contents.on('did-finish-load', logLoadEvent('did-finish-load'))
  contents.on('did-stop-loading', logLoadEvent('did-stop-loading'))
  contents.on('will-prevent-unload', logLoadEvent('will-prevent-unload'))
  contents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    console.warn('[renderer-load]', {
      event: 'did-fail-load',
      webContentsId: contents.id,
      errorCode,
      errorDescription,
      isMainFrame,
    })
  })
  contents.on('console-message', (_event, level, message, lineNumber, sourceId) => {
    if (process.env.VITE_WEWORK_E2E === 'true' && message.startsWith('[desktop-e2e-key] ')) {
      console.info(redactLog(message).slice(0, 1024))
    }
    if (
      process.env.VITE_WEWORK_E2E === 'true' &&
      message.startsWith('[process-explorer-snapshot] ')
    ) {
      console.info('[process-explorer-renderer]', {
        webContentsId: contents.id,
        message: redactLog(message).slice(0, 1024),
      })
    }
    if (
      process.env.VITE_WEWORK_E2E === 'true' &&
      (message.startsWith('[interaction-focus-state]') ||
        message.startsWith('[wework-scheme]') ||
        message.startsWith('[desktop-e2e-drag-start] ') ||
        message.startsWith('[wework-board-refresh] ') ||
        message.startsWith('[wework-board-read] '))
    )
      console.info(redactLog(message).slice(0, 4096))
    if (process.env.VITE_WEWORK_E2E === 'true' && message.startsWith('[wework-e2e-tray] ')) {
      console.info('[wework-e2e-tray-renderer]', {
        webContentsId: contents.id,
        message: redactLog(message).slice(0, 1024),
      })
    }
    const diagnostic = rendererConsoleDiagnostic({
      e2e: process.env.VITE_WEWORK_E2E === 'true',
      level,
      message,
      sourceId,
    })
    if (diagnostic) {
      recordReleaseDiagnostic(diagnostic.type, diagnostic.data)
      console.warn(`[${diagnostic.type}]`, {
        webContentsId: contents.id,
        ...diagnostic.data,
        lineNumber,
      })
    }
    // Keep renderer warnings and errors raised while the splash is still up;
    // they are startup evidence the main process cannot observe itself.
    if (level >= 2 && startupSplash?.snapshot().state !== 'closed') {
      const source = URL.canParse(sourceId) ? redactLog(new URL(sourceId).pathname) : sourceId
      startupRendererLog.record(
        contents.id,
        `[renderer:${level === 3 ? 'error' : 'warning'}] ${source}:${lineNumber} ${message}`
      )
    }
    runtimeDiagnosticsLog.record(contents.id, message)
    executorTransportDiagnosticsLog.record(contents.id, message)
    electronHostDiagnosticsLog.record(contents.id, message)
    smartAppDiagnosticsLog.record(contents.id, message)
    conversationSearchDiagnosticsLog.record(contents.id, message)
    localWorkspaceCatalogLog.record(contents.id, message)
  })
})
const executorHome = resolveWorkbenchExecutorHome({
  environment: process.env,
  metadata: packageMetadata,
  homeDirectory: app.getPath('home'),
})
const startupRendererLog = new RuntimeDiagnosticsLog(
  join(app.getPath('logs'), 'renderer-startup.log'),
  ''
)
const applicationLogDirectory = app.getPath('logs')
const configuredExecutorLogFile = process.env.WEGENT_EXECUTOR_LOG_FILE?.trim()
const runtimeLogDirectories = [
  app.getPath('logs'),
  join(executorHome, 'logs'),
  ...(process.env.WEGENT_EXECUTOR_LOG_DIR?.trim()
    ? [process.env.WEGENT_EXECUTOR_LOG_DIR.trim()]
    : []),
  ...(configuredExecutorLogFile && isAbsolute(configuredExecutorLogFile)
    ? [dirname(configuredExecutorLogFile)]
    : []),
].filter((directory, index, directories) => directories.indexOf(directory) === index)
let cleanTemporaryImages: () => Promise<void> = cleanupStaleTemporaryImages
const logRetention = new LogRetentionService({
  directories: runtimeLogDirectories,
  onResult: reportLogCleanup,
})
const appUpdates = new AppUpdateService({
  store: releaseStore,
  dataDirectory: app.getPath('userData'),
  executorHome,
  currentVersion: app.getVersion(),
  executable: process.execPath,
  resources: process.resourcesPath,
  componentDataDirectory:
    process.env.WEWORK_COMPONENT_DATA_DIRECTORY?.trim() || app.getPath('userData'),
  runningComponents: async () => {
    if (runtimePhase === 'initializing') await startDesktopRuntime()
    return (await runningDesktopComponents()).paths
  },
  runtimeRoot:
    process.env.WEWORK_HARNESS_RUNTIME_ROOT?.trim() || packagedHarnessRuntimePaths().cache,
  dataSchema: packageMetadata.weworkDataSchema ?? 2,
  readableDataSchemas: packageMetadata.weworkReadableDataSchemas ?? [1, 2],
  isPackaged: packagedApplication,
  log: event => appUpdateLogger.info(event),
  shutdown: async () => {
    await prepareApplicationShutdown()
    await closeLocalStores()
    await appUpdateLogger
      .flush()
      .catch(error =>
        console.error('[app-update] failed to flush updater log before installation', error)
      )
  },
  preferencesUnreadable: () => Boolean(preferences?.readFailure),
  installerTakeoverPending: () => windowsInstallation !== null,
  restart: () => {
    app.relaunch()
    app.exit(0)
  },
  onInstallFailure: (error, stopping) => {
    if (!stopping) return
    void showStartupRecovery(error).catch(recoveryError =>
      console.error('[app-update] recovery window failed', recoveryError)
    )
  },
  updateBaseUrl,
})
const systemResume = new SystemResumeBridge(powerMonitor, () => webContents.getAllWebContents())

if (keepE2EWindowInBackground) {
  app.setActivationPolicy('prohibited')
}

if (!hasSingleInstanceLock) app.quit()

function focusStartupSplashIfActive(): boolean {
  const snapshot = startupSplash?.snapshot()
  if (!startupSplashBlocksMainWindowActivation(snapshot ?? null)) return false

  const target = startupSplashWindow
  return target ? presentWindow(target, { source: 'startup-splash', windowLabel: 'splash' }) : false
}

app.on('second-instance', (_event, argv, _workingDirectory, additionalData) => {
  argv.filter(value => value.startsWith('wework://')).forEach(queueScheme)
  const instanceData =
    additionalData && typeof additionalData === 'object'
      ? (additionalData as Record<string, unknown>)
      : {}
  const command =
    typeof instanceData.pluginDevelopmentCommand === 'string'
      ? instanceData.pluginDevelopmentCommand
      : null
  const workspaceOpenRequest = normalizedWorkspaceOpenRequest(instanceData.workspaceOpenRequest)
  if (pluginDevelopmentInstance && command) {
    void pluginDevelopmentChildRuntime?.handleCommand(command).catch(error => {
      console.error('[plugin-development] Command failed', error)
    })
    return
  }
  if (workspaceOpenRequest) queueWorkspaceOpenRequest(workspaceOpenRequest)
  if (keepE2EWindowInBackground) return
  if (focusStartupRecoveryIfActive()) return
  if (focusStartupSplashIfActive()) return
  if (!mainWindow) return
  windowActivationDiagnostics.recordPresentRequest('second-instance', 'main')
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

function normalizedWorkspaceOpenRequest(value: unknown): LocalWorkspaceOpenRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const path = typeof record.path === 'string' ? record.path.trim() : ''
  if (!path) return null
  const label = typeof record.label === 'string' ? record.label.trim() : ''
  return { path, ...(label ? { label } : {}) }
}

function queueWorkspaceOpenRequest(request: LocalWorkspaceOpenRequest): void {
  pendingWorkspaceOpenRequests.push(request)
  desktopHostEvents.publish('wework-open-local-workspace-requested', {})
}

function takePendingWorkspaceOpenRequests(): LocalWorkspaceOpenRequest[] {
  return pendingWorkspaceOpenRequests.splice(0)
}

rendererHealth.on('change', () => {
  mainWindow?.webContents.send('runtime:changed')
})

function configureBrowserGuestSession(browserSession: Session, manager: EmbeddedBrowserManager) {
  installDevicePermissions(
    browserSession,
    manager.profile,
    () => nativeDialogLanguage ?? app.getLocale(),
    (page, keys) => manager.recordDeviceGrant(page, keys)
  )
  browserSession.registerPreloadScript({
    type: 'frame',
    filePath: resolve(packageRoot, 'dist/browser-media-preload.cjs'),
  })
}

function secureDshContents(contents: WebContents, dshUrl: string | (() => string)): void {
  const currentDshUrl = typeof dshUrl === 'function' ? dshUrl : () => dshUrl
  const allowedOrigin = () => new URL(currentDshUrl()).origin
  installContextMenu(contents, 'app')
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('wework://')) {
      queueScheme(url)
      return { action: 'deny' }
    }
    const target = new URL(url)
    if (target.origin === allowedOrigin()) return { action: 'allow' }
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event, url) => {
    if (url.startsWith('wework://')) {
      event.preventDefault()
      queueScheme(url)
      return
    }
    if (new URL(url).origin === allowedOrigin()) return
    event.preventDefault()
    void shell.openExternal(url)
  })
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    const isolatedSurface = isTrustedIsolatedSurfaceAttachment(
      params as Record<string, unknown>,
      currentDshUrl(),
      isolatedSurfacePolicies
    )
    const route = embeddedBrowserRouteFromParams(params as Record<string, unknown>)
    console.log('[webview] attachment requested', {
      ownerId: contents.id,
      partition: params.partition ?? null,
      routeLabel: route?.label ?? null,
      src: params.src ?? null,
      type: isolatedSurface ? 'isolated-surface' : 'browser',
    })
    if (!route && !isolatedSurface) {
      console.warn('[webview] rejected unknown attachment', {
        ownerId: contents.id,
        partition: params.partition ?? null,
        src: params.src ?? null,
      })
      event.preventDefault()
      return
    }
    const queue = pendingEmbeddedBrowserAttachments.get(contents.id) ?? []
    if (isolatedSurface) {
      queue.push({ kind: 'isolated-surface', partition: contents.session })
      delete params.partition
      webPreferences.session = contents.session
      webPreferences.preload = isolatedSurfacePreloadPath
    } else {
      const label = route!.label
      const temporary = label.startsWith(TEMPORARY_WEGENT_PREFIX)
      // A delegated page signs in through OIDC like any other Wegent tab. Its
      // cookies and local storage must never replace the browser's own login.
      params.partition = temporary ? `wegent-${randomUUID()}` : EMBEDDED_BROWSER_PARTITION
      const partition = session.fromPartition(
        params.partition,
        temporary ? { cache: false } : undefined
      )
      if (temporary && embeddedBrowser) {
        embeddedBrowser.installRequestPolicies(partition)
        configureBrowserGuestSession(partition, embeddedBrowser)
      }
      queue.push({ kind: 'browser', label, partition })
      webPreferences.session = partition
      webPreferences.preload = browserAnnotationPreloadPath
      // Only the browser guest can register page tools. The testing API stays off.
      webPreferences.enableBlinkFeatures = 'WebMCP'
    }
    pendingEmbeddedBrowserAttachments.set(contents.id, queue)
    webPreferences.backgroundThrottling = workbenchBackgroundThrottling(process.platform)
    delete params.allowpopups
    delete params.disablewebsecurity
    delete params.webpreferences
    webPreferences.nodeIntegration = false
    // Required with sandbox + contextIsolation so the browser session's frame preload runs inside
    // embedded browser iframes (form draft protection and subframe media revocation). Node stays off.
    webPreferences.nodeIntegrationInSubFrames = !isolatedSurface
    webPreferences.nodeIntegrationInWorker = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.webSecurity = true
    webPreferences.allowRunningInsecureContent = false
    webPreferences.webviewTag = false
    webPreferences.plugins = false
  })
  contents.on('did-attach-webview', (_event, guestContents) => {
    const queue = pendingEmbeddedBrowserAttachments.get(contents.id)
    const pending = queue?.shift()
    if (queue?.length === 0) pendingEmbeddedBrowserAttachments.delete(contents.id)
    if (pending?.kind === 'isolated-surface') {
      if (guestContents.session !== pending.partition) {
        console.warn('[isolated-surface] rejected attached webview with an unexpected session', {
          guestId: guestContents.id,
          ownerId: contents.id,
        })
        guestContents.close()
        return
      }
      console.log('[isolated-surface] isolated Chromium renderer attached', {
        guestId: guestContents.id,
        ownerId: contents.id,
        label: ISOLATED_SURFACE_WINDOW_LABEL,
      })
      // did-attach-webview fires before the guest's first main-frame request, so registering
      // here covers the runtime-config.js fetch without guessing at creation time.
      registerDshWindowLabel(guestContents, ISOLATED_SURFACE_WINDOW_LABEL)
      secureDshContents(guestContents, currentDshUrl)
      return
    }
    if (!pending || !embeddedBrowser || guestContents.session !== pending.partition) {
      console.warn('[embedded-browser] rejected attached webview', {
        guestId: guestContents.id,
        hasBrowserManager: Boolean(embeddedBrowser),
        ownerId: contents.id,
        pendingLabel: pending?.kind === 'browser' ? pending.label : null,
        sessionMatches: guestContents.session === pending?.partition,
      })
      guestContents.close()
      return
    }
    console.log('[embedded-browser] webview attached', {
      guestId: guestContents.id,
      label: pending.label,
      ownerId: contents.id,
    })
    if (pending.label.startsWith(TEMPORARY_WEGENT_PREFIX)) {
      guestContents.once('destroyed', () => {
        void pending.partition.clearData().catch(() => {
          console.warn('[embedded-browser] failed to clear temporary Wegent guest data')
        })
      })
    }
    embeddedBrowser.attach(pending.label, guestContents)
  })
  contents.once('destroyed', () => pendingEmbeddedBrowserAttachments.delete(contents.id))
}

ipcMain.on('wework:browser-form-edited', event => {
  if (!event.senderFrame) return
  embeddedBrowser?.markFormEdited(event.sender.id)
})

ipcMain.on('wework:browser-navigation-committed', (event, payload: unknown) => {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return
  const backForward =
    payload !== null &&
    typeof payload === 'object' &&
    'backForward' in payload &&
    payload.backForward === true
  embeddedBrowser?.noteNavigationCommitted(event.sender.id, backForward)
})

ipcMain.on('wework:browser-media-state', (event, state: unknown) => {
  if (!event.senderFrame || !state || typeof state !== 'object') return
  if (
    event.senderFrame !== event.sender.mainFrame &&
    (event.senderFrame.origin === 'null' ||
      event.senderFrame.origin !== event.sender.mainFrame.origin)
  )
    return
  embeddedBrowser?.setMediaActivity(
    event.sender.id,
    'camera' in state && state.camera === true,
    'microphone' in state && state.microphone === true,
    event.senderFrame.frameTreeNodeId
  )
})

ipcMain.on('wework:browser-annotation-event', (event, payload: unknown) => {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return
  browserAnnotations?.handleRuntimeEvent(event.sender.id, payload)
})

function embeddedBrowserRouteFromParams(
  params: Record<string, unknown>
): { label: string; routePartition: string } | null {
  const customLabel = params['data-wework-browser-label']
  const partition = typeof params.partition === 'string' ? params.partition : null
  const routePartition = embeddedBrowserRoutePartition(partition)
  if (!routePartition?.startsWith(EMBEDDED_BROWSER_ROUTE_PARTITION_PREFIX)) return null
  if (
    typeof customLabel === 'string' &&
    customLabel.trim() &&
    routePartition ===
      `${EMBEDDED_BROWSER_ROUTE_PARTITION_PREFIX}${encodeURIComponent(
        `wework\0${customLabel.trim()}`
      )}`
  ) {
    return { label: customLabel.trim(), routePartition }
  }
  try {
    const identity = decodeURIComponent(
      routePartition.slice(EMBEDDED_BROWSER_ROUTE_PARTITION_PREFIX.length)
    )
    const [scope, label] = identity.split('\0')
    if (scope !== 'wework' || !label?.trim()) return null
    return { label: label.trim(), routePartition }
  } catch {
    return null
  }
}

function embeddedBrowserRoutePartition(partition: string | null): string | null {
  if (!partition) return null
  const hostSeparatorIndex = partition.lastIndexOf(EMBEDDED_BROWSER_ROUTE_HOST_SEPARATOR)
  if (hostSeparatorIndex === -1) return partition
  const hostIdentity = partition.slice(
    hostSeparatorIndex + EMBEDDED_BROWSER_ROUTE_HOST_SEPARATOR.length
  )
  const generationSeparatorIndex = hostIdentity.lastIndexOf(':')
  if (generationSeparatorIndex === -1) return null
  const rendererInstanceId = hostIdentity.slice(0, generationSeparatorIndex)
  const hostGeneration = Number(hostIdentity.slice(generationSeparatorIndex + 1))
  if (!rendererInstanceId || !Number.isInteger(hostGeneration) || hostGeneration <= 0) {
    return null
  }
  return partition.slice(0, hostSeparatorIndex)
}

function registerDshWindowLabel(contents: WebContents, label: string): void {
  dshWindowLabels.set(contents.id, label)
  const clearWindowBrowserState = () => {
    if (label === 'main') smartAppWindows.setMainReady(false)
    embeddedBrowser?.openTargets.clearWindow(label)
    embeddedBrowser?.clearViewportObserversForWindow(label)
    embeddedBrowser?.clearRightPanelShortcutForWindow(label)
  }
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) clearWindowBrowserState()
  })
  contents.on('render-process-gone', clearWindowBrowserState)
  contents.once('destroyed', () => {
    clearWindowBrowserState()
    dshWindowLabels.delete(contents.id)
    if (label === 'main') notifyUnusedSmartApps(smartAppWindows.close(contents.id))
  })
}

function installDshWindowLabelHeaders(): void {
  const releaseRedirect = process.env.WEWORK_E2E_DSH_RELEASE_REDIRECT
  delete process.env.WEWORK_E2E_DSH_RELEASE_REDIRECT
  if (
    releaseRedirect &&
    process.env.VITE_WEWORK_E2E === 'true' &&
    process.env.WEWORK_E2E_CONTROL_URL
  ) {
    installE2eDshReleaseRedirect(session.defaultSession.webRequest, releaseRedirect)
  }
  session.defaultSession.webRequest.onErrorOccurred(
    { urls: ['http://127.0.0.1/*', 'http://localhost/*'] },
    details => {
      rendererStartupLoader.requestFailed(details)
      const diagnostic = {
        at: new Date().toISOString(),
        path: new URL(details.url).pathname,
        method: details.method,
        error: details.error,
        webContentsId: details.webContentsId,
      }
      if (
        diagnostic.path === '/wework/executor/v1/rpc' &&
        typeof details.webContentsId === 'number'
      ) {
        executorTransportDiagnosticsLog.record(
          details.webContentsId,
          '[Wework] Executor transport diagnostic ' + JSON.stringify(diagnostic)
        )
      }
      if (process.env.VITE_WEWORK_E2E === 'true') {
        console.error('[desktop-e2e-network-error]', diagnostic)
      }
    }
  )
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const label =
      typeof details.webContentsId === 'number'
        ? dshWindowLabels.get(details.webContentsId)
        : undefined
    callback({
      requestHeaders: dshBrowserRequestHeaders(
        details.url,
        label
          ? { ...details.requestHeaders, 'X-Wework-Window-Label': label }
          : details.requestHeaders
      ),
    })
  })
  session.defaultSession.on('will-download', (_event, item, webContents) => {
    const decision = desktopDownloadPolicy.apply(item, webContents)
    const windowLabel = dshWindowLabels.get(webContents.id) ?? 'main'
    item.once('done', (_doneEvent, state) => {
      if (state !== 'completed') return
      const savePath = item.getSavePath() || (decision.mode === 'save-path' ? decision.path : '')
      if (!savePath) return
      desktopHostEvents.publish('desktopDownload.completed', {
        savePath,
        filename: basename(savePath),
        windowLabel,
        completedAtMs: Date.now(),
      })
    })
  })
  void desktopDownloadPolicy.prepare()
}

function layoutPrimaryView(): void {
  embeddedBrowser?.layoutAll()
}

async function loadPrimaryDshDocument(): Promise<void> {
  if (!mainWindow || !desktopRuntime) return
  if (!desktopRuntime.state().ready) return
  if (primaryDshLoaded) return
  logStartupStep('primary-renderer-load', 'started')
  rendererHealth.loading()
  const dshUrl = desktopRuntime.coreDshUrl()
  const contents = mainWindow.webContents
  if (!primaryDshConfigured) {
    secureDshContents(contents, () => desktopRuntime?.coreDshUrl() ?? dshUrl)
    registerDshWindowLabel(contents, 'main')
    contents.on('unresponsive', () => rendererHealth.unresponsive())
    contents.on('responsive', () => rendererHealth.responsive())
    contents.on('render-process-gone', (_event, details) => {
      primaryDshLoaded = false
      if (isShuttingDown()) return
      if (!rendererHealth.crashed(details.reason)) {
        runtimeError = 'DSH renderer repeatedly crashed'
        return
      }
      rendererHealth.recreating()
      void loadPrimaryDshView().catch(error => {
        runtimeError = error instanceof Error ? error.message : String(error)
        rendererHealth.failed('renderer_recreation_failed')
      })
    })
    primaryDshConfigured = true
  }
  try {
    await rendererStorage
      ?.prepareOrigin(new URL(dshUrl).origin, {
        clearAll: () => contents.session.clearData({ dataTypes: ['localStorage'] }),
        clearOrigin: origin =>
          contents.session.clearData({
            dataTypes: ['localStorage'],
            origins: [origin],
            originMatchingMode: 'origin-in-all-contexts',
          }),
      })
      .catch(error => {
        console.warn(
          '[renderer-storage] Origin cleanup failed; opening with browser state preserved',
          error
        )
      })
    const targetUrl = new URL(dshUrl)
    if (pluginDevelopmentInstance) {
      targetUrl.searchParams.set(
        'weworkDevTitle',
        process.env.WEWORK_PLUGIN_DEVELOPMENT_TITLE?.trim() || 'Core DSH plugin'
      )
      const sourceRoot = process.env.WEWORK_PLUGIN_DEVELOPMENT_ROOT?.trim()
      if (sourceRoot) targetUrl.searchParams.set('weworkDevWorktree', sourceRoot)
    }
    startupProgress.report('renderer')
    await rendererStartupLoader.load({
      webContentsId: contents.id,
      url: targetUrl.toString(),
      load: () =>
        contents.loadURL(targetUrl.toString(), {
          extraHeaders: 'X-Wework-Window-Label: main',
        }),
      onRecovery: () =>
        console.warn('[startup-network-recovery] reloading interrupted entry modules'),
    })
    // A retry after a failed Core restart goes through this loader too.
    if (await smartAppWindows.finishRestore(restoreFixedWorkspaceWindows)) notifyUnusedSmartApps([])
    // A crash during restoration joins this load. Recreate the lost document
    // before reporting ready, within the renderer's existing crash budget.
    if (isShuttingDown() || mainWindow?.webContents !== contents) return
    const { state } = rendererHealth.snapshot()
    if (state === 'recreating') return loadPrimaryDshDocument()
    if (state === 'failed')
      throw new Error(runtimeError ?? 'Core renderer failed during restoration')
    primaryDshLoaded = true
    runtimeError = null
    if (lastStartupFailure?.source === 'core_dsh_restart') {
      lastStartupFailure = null
      runtimePhase = 'ready'
      startStartupMaintenance('development status', () =>
        pluginDevelopmentChildRuntime?.writeState('ready')
      )
    }
    rendererHealth.ready()
    logStartupStep('primary-renderer-load', 'completed')
    void presentStartupWindow('document-loaded').catch(error => {
      console.error('[startup] failed to present the loaded desktop', error)
    })
    startStartupMaintenance('plugin diagnostics', async () => {
      const plugins = await desktopRuntime!.listCoreDshPlugins()
      const pluginName = await detectCoreDshStartupPluginFailure(
        contents,
        plugins.filter(plugin => plugin.enabled && plugin.canToggle).map(plugin => plugin.name)
      )
      if (!pluginName || isShuttingDown() || contents.isDestroyed()) return
      console.warn('[core-dsh] plugin failed to load', { pluginName })
      logStartupStep('core-dsh-plugin-load', 'failed', { plugin: pluginName })
      await runtimeStartPromise
      if (!isShuttingDown() && (await desktopRuntime?.isolateFailedStartupPlugin(pluginName))) {
        await restartPrimaryCoreDsh()
      }
    })
  } catch (error) {
    primaryDshLoaded = false
    rendererHealth.failed('renderer_load_failed')
    logStartupStep('primary-renderer-load', 'failed')
    startupTelemetry.fail('renderer_load')
    throw error
  }
}

function disposeSystemDragWindow(): void {
  systemDragWindow?.destroy()
  pendingSystemDragWindow?.destroy()
  systemDragWindow = null
  pendingSystemDragWindow = null
  systemDragWindowCreationPromise = null
}

function disposeWorkspaceWindows(): void {
  const windows = [...workspaceWindows.values()]
  workspaceWindows.clear()
  for (const workspaceWindow of windows) {
    if (!workspaceWindow.isDestroyed()) workspaceWindow.destroy()
  }
}

function disposeCoreDshViews(): void {
  disposeWorkspaceWindows()
  disposeSystemDragWindow()
  popoutWindow?.destroy()
  popoutWindow = null
  processExplorerWindow?.destroy()
  processExplorerWindow = null
  popoutWindowCreationPromise = null
  popoutWindowReadyPromise = null
  popoutWindowMode = 'composer'
  primaryDshLoaded = false
}

async function runPrimaryCoreDshRestart(loadDocument: () => Promise<void>): Promise<void> {
  if (isShuttingDown()) throw new Error('Core desktop runtime is shutting down')
  try {
    if (!desktopRuntime) throw new Error('Core desktop runtime is unavailable')
    runtimePhase = 'initializing'
    runtimeError = null
    lastStartupFailure = null
    rendererHealth.loading()
    notifyRuntimeChanged()
    smartAppWindows.beginRestore()
    disposeCoreDshViews()
    await mainWindow?.webContents.loadURL('about:blank')
    await desktopRuntime.restartCoreDsh()
    await loadDocument()
    runtimePhase = lastStartupFailure ? 'failed' : 'ready'
    notifyRuntimeChanged()
  } catch (error) {
    recordStartupFailure(error, 'core_dsh_restart')
    rendererHealth.failed('core_dsh_restart_failed')
    throw error
  }
}

function scheduleCoreDshRestart(): void {
  setTimeout(() => {
    void restartPrimaryCoreDsh().catch(error => {
      console.error('[runtime] Core DSH restart failed', error)
    })
  }, 100)
}

const presentedWorkbenchWindows = new WeakSet<BrowserWindow>()

function workbenchWindowActivity(window: BrowserWindow) {
  // The macOS headless runner renders an initially unshown window for DOM assertions.
  if (keepE2EWindowInBackground && window === mainWindow && !presentedWorkbenchWindows.has(window))
    return 'foreground'
  if (!window.isVisible() || window.isMinimized()) return 'hidden'
  return window.isFocused() ? 'foreground' : 'background'
}

function observeWorkbenchWindowActivity(window: BrowserWindow) {
  recoverExternallyRevealedWindow(window, process.platform)
  const notify = () => {
    if (!window.webContents.isDestroyed())
      window.webContents.send('window:workbench-activity', workbenchWindowActivity(window))
  }
  window.on('focus', notify)
  window.on('blur', notify)
  window.on('show', () => {
    presentedWorkbenchWindows.add(window)
    notify()
  })
  window.on('hide', notify)
  window.on('minimize', notify)
  window.on('restore', notify)
}

async function openWorkspaceWindow(
  input: {
    label: string
    route: string
    title: string
  },
  additionalRoutes?: readonly string[]
): Promise<void> {
  if (!desktopRuntime) throw new Error('Core desktop runtime is unavailable')
  if (!/^workspace-[a-zA-Z0-9_-]+$/.test(input.label)) {
    throw new Error(`Workspace window label is invalid: ${input.label}`)
  }
  const existing = workspaceWindows.get(input.label)
  if (existing && !existing.isDestroyed()) {
    presentWindow(existing, { source: 'workspace-window', windowLabel: input.label })
    return
  }
  const dshUrl = desktopRuntime.coreDshUrl()
  const target = new URL(input.route, desktopRuntime.coreDshOrigin())
  if (target.origin !== new URL(dshUrl).origin) {
    throw new Error('Workspace window route must belong to the Core DSH runtime')
  }
  const workspaceWindow = new BrowserWindow({
    ...desktopWindowFrameOptions(38),
    width: 1280,
    height: 800,
    title: input.title,
    backgroundColor: desktopAppearance.current().backgroundColor,
    show: false,
    webPreferences: workbenchWebPreferences(),
  })
  workspaceWindows.set(input.label, workspaceWindow)
  secureDshContents(workspaceWindow.webContents, dshUrl)
  registerDshWindowLabel(workspaceWindow.webContents, input.label)
  const contentsId = workspaceWindow.webContents.id
  smartAppWindows.reserve(contentsId, target, additionalRoutes)
  observeWorkbenchWindowActivity(workspaceWindow)
  // Only a user close returns pinned tabs. Windows destroyed by shutdown or a
  // runtime restart keep them, even after an earlier close was cancelled: they
  // leave `workspaceWindows` before they are destroyed.
  let closedByUser = false
  workspaceWindow.on('close', () => {
    closedByUser = !isShuttingDown()
  })
  workspaceWindow.on('closed', () => {
    const registered = workspaceWindows.get(input.label) === workspaceWindow
    if (registered) workspaceWindows.delete(input.label)
    if (registered && closedByUser) {
      void returnWindowTabsToMain(input.label, contentsId)
      void forgetWindowQueuedFollowUps(input.label)
    } else {
      notifyUnusedSmartApps(smartAppWindows.close(contentsId))
    }
    menuCapabilities.delete(input.label)
    syncApplicationMenuCapabilities()
  })
  try {
    await workspaceWindow.loadURL(target.toString(), {
      extraHeaders: `X-Wework-Window-Label: ${input.label}`,
    })
    presentWindow(workspaceWindow, { source: 'workspace-window', windowLabel: input.label })
  } catch (error) {
    workspaceWindows.delete(input.label)
    workspaceWindow.destroy()
    throw error
  }
}

async function returnWindowTabsToMain(windowLabel: string, contentsId: number): Promise<void> {
  try {
    const updated = await requiredPreferences().returnWindowTabs(windowLabel)
    if (updated) {
      if (mainWindow && !mainWindow.isDestroyed())
        smartAppWindows.returnPinned(contentsId, mainWindow.webContents.id, updated.returnedApps)
      desktopHostEvents.publish('preferences.changed', updated.preferences)
    }
  } catch (error) {
    console.error(`[workspace-window] failed to return pinned tabs from ${windowLabel}`, error)
  } finally {
    notifyUnusedSmartApps(smartAppWindows.close(contentsId))
  }
}

function notifyUnusedSmartApps(ids: string[]): void {
  if (isShuttingDown()) return
  const unused = smartAppWindows.takeUnused(ids)
  if (unused.length && mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send('window:smart-apps-unused', unused)
}

/**
 * A closed window's label is not used again, so its queued follow-ups could never be restored.
 * The renderer owns the key format: see runtimeConversationQueuePersistence.ts.
 */
async function forgetWindowQueuedFollowUps(windowLabel: string): Promise<void> {
  try {
    await rendererStorage?.removeByPrefix(
      `wework.queuedFollowUps.v1:${encodeURIComponent(windowLabel)}:`
    )
  } catch (error) {
    console.error(`[workspace-window] failed to remove queued messages of ${windowLabel}`, error)
  }
}

/** Resolves the native window behind a renderer's desktop window label. */
function labeledWindow(label: string): BrowserWindow | null {
  if (label === 'main') return mainWindow
  if (label === 'popout-window') return popoutWindow
  if (label === 'system-drag-panel') return systemDragWindow
  if (label === 'process-explorer') return processExplorerWindow
  return workspaceWindows.get(label) ?? null
}

async function restoreFixedWorkspaceWindows(): Promise<void> {
  const descriptors = fixedWorkspaceWindowDescriptors(await requiredPreferences().read())
  await Promise.all(
    descriptors.map(descriptor =>
      openWorkspaceWindow(descriptor, descriptor.additionalRoutes).catch(error => {
        console.error(`[workspace-window] failed to restore ${descriptor.label}`, error)
      })
    )
  )
}

async function ensureAuxiliaryWindow(
  kind: 'system-drag-panel' | 'popout-window'
): Promise<BrowserWindow> {
  if (!desktopRuntime) throw new Error('Core desktop runtime is unavailable')
  const existing = kind === 'system-drag-panel' ? systemDragWindow : popoutWindow
  if (existing && !existing.isDestroyed()) return existing
  if (kind === 'system-drag-panel' && systemDragWindowCreationPromise) {
    return systemDragWindowCreationPromise
  }
  if (kind === 'popout-window' && popoutWindowCreationPromise) {
    return popoutWindowCreationPromise
  }
  const creationPromise = createAuxiliaryWindow(kind)
  if (kind === 'system-drag-panel') {
    systemDragWindowCreationPromise = creationPromise
    try {
      return await creationPromise
    } finally {
      if (systemDragWindowCreationPromise === creationPromise) {
        systemDragWindowCreationPromise = null
      }
    }
  }
  popoutWindowCreationPromise = creationPromise
  try {
    return await creationPromise
  } finally {
    if (popoutWindowCreationPromise === creationPromise) {
      popoutWindowCreationPromise = null
    }
  }
}

async function createAuxiliaryWindow(
  kind: 'system-drag-panel' | 'popout-window'
): Promise<BrowserWindow> {
  if (!desktopRuntime) throw new Error('Core desktop runtime is unavailable')
  const isSystemDrag = kind === 'system-drag-panel'
  const target = resolveDshAppRoute(
    desktopRuntime.coreDshUrl(),
    isSystemDrag ? 'system-drag' : 'popout'
  )
  const auxiliaryWindow = new BrowserWindow({
    width: isSystemDrag ? 440 : POPOUT_WINDOW_SIZES.composer.width,
    height: isSystemDrag ? 60 : POPOUT_WINDOW_SIZES.composer.height,
    parent: isSystemDrag
      ? (BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined)
      : undefined,
    resizable: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: isSystemDrag,
    show: false,
    type: isSystemDrag && process.platform === 'darwin' ? 'panel' : undefined,
    backgroundColor: '#00000000',
    webPreferences: {
      backgroundThrottling: workbenchBackgroundThrottling(process.platform),
      preload: dshPreloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  if (isSystemDrag) pendingSystemDragWindow = auxiliaryWindow
  secureDshContents(auxiliaryWindow.webContents, desktopRuntime.coreDshUrl())
  registerDshWindowLabel(auxiliaryWindow.webContents, kind)
  if (!isSystemDrag) {
    observeWorkbenchWindowActivity(auxiliaryWindow)
    auxiliaryWindow.webContents.on('before-input-event', (event, input) => {
      handlePopoutWindowInput(event, input, () => auxiliaryWindow.hide())
    })
  }
  auxiliaryWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
    console.error('[auxiliary-window] renderer failed to load', {
      kind,
      code,
      description,
      url,
    })
  })
  auxiliaryWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[auxiliary-window] renderer process exited', { kind, ...details })
  })
  auxiliaryWindow.on('closed', () => {
    if (kind === 'system-drag-panel') {
      if (systemDragWindow === auxiliaryWindow) systemDragWindow = null
      if (pendingSystemDragWindow === auxiliaryWindow) pendingSystemDragWindow = null
    } else {
      if (popoutWindow === auxiliaryWindow) {
        popoutWindow = null
        popoutWindowMode = 'composer'
      }
      if (popoutWindowReadyPromise === readinessPromise) {
        popoutWindowReadyPromise = null
      }
    }
  })
  let readinessPromise: Promise<void> | null = null
  try {
    await auxiliaryWindow.loadURL(target.toString(), {
      extraHeaders: `X-Wework-Window-Label: ${kind}`,
    })
    if (isSystemDrag) {
      readinessPromise = waitForRendererSelector(
        auxiliaryWindow.webContents,
        '[data-testid="system-drag-panel"]'
      )
      await readinessPromise
      if (pendingSystemDragWindow !== auxiliaryWindow || auxiliaryWindow.isDestroyed()) {
        throw new Error('System drag panel creation was disposed')
      }
      pendingSystemDragWindow = null
      systemDragWindow = auxiliaryWindow
    } else {
      popoutWindow = auxiliaryWindow
      resizePopoutWindow('composer', popoutWindowMode)
      readinessPromise = waitForRendererSelector(
        auxiliaryWindow.webContents,
        '[data-testid="popout-workbench-page"]'
      )
      popoutWindowReadyPromise = readinessPromise
      void readinessPromise.catch(error => {
        console.error('[popout-window] renderer failed to become ready', error)
      })
    }
    return auxiliaryWindow
  } catch (error) {
    if (pendingSystemDragWindow === auxiliaryWindow) pendingSystemDragWindow = null
    if (!auxiliaryWindow.isDestroyed()) auxiliaryWindow.destroy()
    throw error
  }
}

/**
 * Opens (or focuses) the standalone process explorer window. It is a plain,
 * resizable window that loads the renderer's /process-explorer route, mirroring
 * how the popout and system-drag auxiliary windows are created.
 */
async function openProcessExplorerWindow(): Promise<void> {
  if (!desktopRuntime) throw new Error('Core desktop runtime is unavailable')
  const existing = processExplorerWindow
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }
  const target = resolveDshAppRoute(desktopRuntime.coreDshUrl(), 'process-explorer')
  const window = new BrowserWindow({
    width: 720,
    height: 640,
    minWidth: 520,
    minHeight: 360,
    title: 'Process Explorer',
    autoHideMenuBar: true,
    backgroundColor: desktopAppearance.current().backgroundColor,
    show: false,
    webPreferences: {
      // Keep the default throttling: the explorer pauses sampling while
      // `document.hidden`, which stays false on macOS and Linux when
      // background throttling is disabled.
      preload: dshPreloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  processExplorerWindow = window
  window.removeMenu()
  window.setMenuBarVisibility(false)
  secureDshContents(window.webContents, desktopRuntime.coreDshUrl())
  registerDshWindowLabel(window.webContents, 'process-explorer')
  window.webContents.on('did-fail-load', (_event, code, description, url) => {
    console.error('[process-explorer] renderer failed to load', { code, description, url })
  })
  window.on('closed', () => {
    if (processExplorerWindow === window) processExplorerWindow = null
  })
  try {
    await window.loadURL(target.toString(), {
      extraHeaders: 'X-Wework-Window-Label: process-explorer',
    })
    await waitForRendererSelector(
      window.webContents,
      '[data-testid="process-explorer-window"], [data-testid="standalone-route-unavailable"]'
    )
    window.show()
    window.focus()
  } catch (error) {
    if (processExplorerWindow === window) processExplorerWindow = null
    if (!window.isDestroyed()) window.destroy()
    throw error
  }
}

function resizePopoutWindow(previousMode: PopoutWindowMode, mode: PopoutWindowMode): void {
  const target = popoutWindow
  if (!target || target.isDestroyed()) return

  const current = target.getBounds()
  const center = {
    x: current.x + current.width / 2,
    y: current.y + current.height / 2,
  }
  const workArea = screen.getDisplayNearestPoint(center).workArea
  target.setBounds(popoutWindowBounds(current, workArea, previousMode, mode))
}

async function showSystemDragPanel(): Promise<number> {
  const presentationId = ++systemDragPresentationSequence
  systemDragPresentationId = presentationId
  systemDragPresentedAt = Date.now()
  systemDragPresentationRequested = true
  publishSystemDragContext()
  let target: BrowserWindow
  try {
    target = await ensureAuxiliaryWindow('system-drag-panel')
  } catch (error) {
    if (systemDragPresentationId === presentationId) {
      systemDragPresentationId = null
      publishSystemDragContext()
    }
    throw error
  }
  if (systemDragPresentationId !== presentationId || !systemDragPresentationRequested) {
    return presentationId
  }
  const owner = BrowserWindow.getFocusedWindow() ?? mainWindow
  if (owner && owner !== target && target.getParentWindow() !== owner) {
    target.setParentWindow(owner)
  }
  target.setAlwaysOnTop(true, 'pop-up-menu')
  if (process.platform === 'darwin') {
    target.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    })
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const x = Math.round(display.workArea.x + (display.workArea.width - 440) / 2)
  target.setPosition(x, display.workArea.y + 8)
  target.showInactive()
  target.moveTop()
  return presentationId
}

async function showPopoutWindow(): Promise<void> {
  const target = await ensureAuxiliaryWindow('popout-window')
  await popoutWindowReadyPromise
  if (keepE2EWindowInBackground) {
    e2eForegroundActivationAllowed = true
    app.setActivationPolicy('accessory')
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const bounds = target.getBounds()
  target.setPosition(
    Math.round(display.workArea.x + (display.workArea.width - bounds.width) / 2),
    Math.round(display.workArea.y + (display.workArea.height - bounds.height) / 2)
  )
  presentWindow(target, { source: 'popout-window', windowLabel: 'popout-window' })
}

async function togglePopoutWindow(): Promise<void> {
  if (popoutWindow && !popoutWindow.isDestroyed() && popoutWindow.isVisible()) {
    popoutWindow.hide()
    return
  }
  await showPopoutWindow()
}

async function waitWithBudget(task: Promise<void>, budgetMs: number): Promise<void> {
  const safeTask = task.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      safeTask,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, budgetMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function updateDesktopPreferences(
  patch: Record<string, unknown>,
  expectedTelemetryConsentRevision?: number,
  verify?: () => Promise<void>
): Promise<Record<string, unknown>> {
  if (!desktopPreferences) throw new Error('Desktop preferences are unavailable')
  if (Object.hasOwn(patch, 'appearanceThemeSnapshot') && patch.appearanceThemeSnapshot !== null) {
    const snapshot = normalizeAppearanceThemeSnapshot(patch.appearanceThemeSnapshot)
    if (!snapshot) throw new Error('appearanceThemeSnapshot is invalid')
    patch = { ...patch, appearanceThemeSnapshot: snapshot }
  }
  const updated = await desktopPreferences.update(patch, expectedTelemetryConsentRevision, verify)
  if (
    Object.hasOwn(patch, 'language') ||
    Object.hasOwn(patch, 'trayRunningEnabled') ||
    Object.hasOwn(patch, 'trayUsageEnabled') ||
    Object.hasOwn(patch, 'trayWegentUsageEnabled') ||
    Object.hasOwn(patch, 'localCodexSubscriptionEnabled')
  ) {
    void trayNativeStatus?.refresh()
  }
  if (Object.hasOwn(patch, 'appearanceMode') || Object.hasOwn(patch, 'appearanceThemeSnapshot')) {
    desktopAppearance.update(updated)
  }
  if (Object.hasOwn(patch, 'windowActivationDiagnosticsEnabled')) {
    applyWindowActivationDiagnosticsPreference(updated)
  }
  if (
    Object.hasOwn(patch, 'browserDownloadDirectory') ||
    Object.hasOwn(patch, 'browserAskBeforeDownload')
  ) {
    // Bound the wait so an unresponsive network share cannot stall preference saves.
    await waitWithBudget(desktopDownloadPolicy.update(updated), 200)
  }
  return updated
}

async function createWindow(
  startupTheme: StartupSplashTheme,
  savedWindowState: unknown
): Promise<void> {
  const startupDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const startupLayout = startupWindowLayout(
    startupDisplay.workArea,
    savedWindowState,
    screen.getAllDisplays().map(display => display.workArea)
  )
  logStartupStep('windows-create', 'started', { theme: startupTheme, layout: startupLayout })
  const developmentTitle = process.env.WEWORK_PLUGIN_DEVELOPMENT_TITLE?.trim()
  const windowTitle =
    pluginDevelopmentInstance && developmentTitle
      ? `Wework Plugin Development — ${developmentTitle}`
      : (developmentDockIdentity?.displayName ?? 'Wework')
  const frameOptions = desktopWindowFrameOptions(48)
  mainWindow = new BrowserWindow({
    ...frameOptions,
    ...desktopE2EWindowOptions(process.env, process.platform),
    ...startupLayout.bounds,
    title: windowTitle,
    backgroundColor: startupTheme === 'dark' ? '#181818' : '#fafafa',
    show: false,
    webPreferences: workbenchWebPreferences(),
  })
  installE2ERendererCpuProfiling(mainWindow.webContents)
  observeWorkbenchWindowActivity(mainWindow)
  startupSplashWindow = new BrowserWindow({
    ...frameOptions,
    ...startupLayout.bounds,
    title: windowTitle,
    backgroundColor: startupTheme === 'dark' ? '#05070d' : '#fafafa',
    show: false,
    webPreferences: {
      backgroundThrottling: false,
      preload: startupSplashPreloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  startupSplash = new StartupSplash({
    window: {
      close: () => startupSplashWindow?.close(),
      isDestroyed: () => startupSplashWindow?.isDestroyed() ?? true,
      isVisible: () => startupSplashWindow?.isVisible() ?? false,
      on: (_event, listener) => startupSplashWindow?.on('close', listener),
      once: (_event, listener) => startupSplashWindow?.once('closed', listener),
      show: async () => {
        if (keepE2EWindowInBackground) return
        const target = startupSplashWindow
        if (!target) throw new Error('Startup splash window is unavailable')
        target.show()
        if (startupLayout.maximized) {
          try {
            target.maximize()
          } catch (error) {
            console.warn('[startup-splash] failed to maximize startup window', error)
          }
        }
      },
      setOpacity: opacity => startupSplashWindow?.setOpacity(opacity),
      webContents: {
        capturePage: async () => {
          if (!startupSplashWindow) throw new Error('Startup splash window is unavailable')
          return startupSplashWindow.webContents.capturePage()
        },
        executeJavaScript: async code => {
          if (!startupSplashWindow) throw new Error('Startup splash window is unavailable')
          return startupSplashWindow.webContents.executeJavaScript(code)
        },
        isDestroyed: () => startupSplashWindow?.webContents.isDestroyed() ?? true,
        send: (channel, payload) => {
          startupSplashWindow?.webContents.send(channel, payload)
        },
      },
    },
    theme: startupTheme,
    // The splash is the only visible window until the workbench reports
    // readiness, so a user closing it through the native close button means
    // quitting the application instead of dismissing the window.
    onCloseRequest: () => {
      if (applicationShutdown.isExiting) return
      requestApplicationShutdown(() => app.quit())
    },
  })
  startupSplashWindow.on('closed', () => {
    startupSplashWindow = null
  })
  startupProgress.report('launch')
  mainWindow.on('focus', () => {
    mainWindow?.webContents.send('window:focus-changed', true)
  })
  mainWindow.on('blur', () => {
    mainWindow?.webContents.send('window:focus-changed', false)
  })
  mainWindow.on('resize', layoutPrimaryView)
  mainWindow.on('close', event => {
    if (applicationShutdown.isExiting) return
    if (pluginDevelopmentInstance) {
      requestApplicationShutdown(() => app.quit())
      return
    }
    event.preventDefault()
    void handleMainWindowCloseRequest()
  })
  mainWindow.on('hide', () => computerUse?.closePermissionGuide())
  mainWindow.on('closed', () => {
    computerUse?.closePermissionGuide()
    primaryDshLoaded = false
    primaryDshConfigured = false
    mainWindow = null
  })
  const mainShellLoading = mainWindow.loadFile(resolve(packageRoot, 'dist/shell/index.html'), {
    query: { theme: startupTheme },
  })
  logStartupStep('startup-splash-load', 'started')
  await startupSplashWindow.loadFile(resolve(packageRoot, 'dist/shell/startup-splash/index.html'), {
    query: {
      theme: startupTheme,
      ...(startupTiming ? { slowAfterMs: String(startupTiming.slowAfterMs) } : {}),
    },
  })
  logStartupStep('startup-splash-load', 'completed')
  logStartupStep('startup-splash-show', 'started')
  await startupSplash.show()
  if (startupTiming) {
    startupSplashObserver = observeStartupSplash(startupSplashWindow, startupSplashInspection)
  }
  logStartupStep('startup-splash-show', 'completed')
  logStartupStep('main-shell-load', 'started')
  startupProgress.report('shell')
  await mainShellLoading
  logStartupStep('main-shell-load', 'completed')
  logStartupStep('windows-create', 'completed')
}

async function setDockVisible(visible: boolean): Promise<void> {
  if (process.platform !== 'darwin' || !app.dock) {
    dockVisible = true
    return
  }
  if (dockVisible === visible) return
  if (visible) await app.dock.show()
  else await app.dock.hide()
  dockVisible = visible
}

async function holdStartupSplashForDesktopE2e(): Promise<void> {
  const holdMs = resolveStartupSplashHoldMs(process.env)
  if (holdMs <= 0) return
  logStartupStep('startup-splash-hold', 'started', { holdMs })
  await new Promise<void>(resolve => {
    setTimeout(resolve, holdMs)
  })
  logStartupStep('startup-splash-hold', 'completed')
}

async function startupSplashInspection() {
  return {
    ...(await inspectStartupSplash(startupSplashWindow)),
    failure: lastStartupFailure,
    logDirectory: app.getPath('logs'),
  }
}

async function applyWindowCloseDecision(decision: WindowCloseDecision): Promise<void> {
  switch (decision.type) {
    case 'allow-close':
    case 'no-action':
      return
    case 'request-quit':
      requestApplicationShutdown(() => app.quit())
      return
    case 'show-close-to-tray-confirmation':
      desktopHostEvents.publish('window.close-to-tray-requested', {})
      return
    case 'hide-to-background':
      await hideMainWindowToBackground()
  }
}

async function handleMainWindowCloseRequest(): Promise<void> {
  try {
    const decision = await windowClosePolicy?.requestClose(false)
    if (decision) await applyWindowCloseDecision(decision)
  } catch (error) {
    console.error('[window] failed to process close request', error)
  }
}

async function hideMainWindowToBackground(): Promise<void> {
  const target = mainWindow
  if (!target || target.isDestroyed()) return
  console.log('windowWillClose: electron close-to-tray')
  target.hide()
  if (process.platform === 'darwin') {
    if (keepE2EWindowInBackground) {
      e2eForegroundActivationAllowed = false
      app.setActivationPolicy('prohibited')
    }
    app.hide()
    await setDockVisible(false)
  }
}

async function closeMainWindowToTray(): Promise<void> {
  const decision = await windowClosePolicy?.confirmCloseToTray()
  if (decision) await applyWindowCloseDecision(decision)
}

async function cancelMainWindowClose(): Promise<void> {
  const decision = await windowClosePolicy?.cancelCloseToTray()
  if (decision) await applyWindowCloseDecision(decision)
}

const presentStartupWindow = createStartupReadyHandler(async (source: string) => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (quitting) return
    throw new Error('The main window is unavailable during startup')
  }
  logStartupStep('startup-window-presentation', 'started', { source })
  await holdStartupSplashForDesktopE2e()
  // A quit request during startup owns the exit: never present the
  // workbench while shutdown is already tearing the app down.
  if (quitting) return
  if (lastStartupFailure) throw new Error(lastStartupFailure.message)
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('The main window closed before startup handoff')
  }
  const target = mainWindow
  const splash = startupSplash
  const splashWindow = startupSplashWindow
  let handoffActive = true
  const canPresent = () => !quitting && !lastStartupFailure && !target.isDestroyed()
  const shouldContinue = () => handoffActive && canPresent()
  try {
    if (!splash || !splashWindow) throw new Error('Startup splash is unavailable for handoff')
    await splash.handoff({
      update: startupProgress.complete(),
      capturePath: process.env.WEWORK_E2E_STARTUP_SPLASH_CAPTURE?.trim(),
      shouldContinue,
      prepareMainWindow: async () => {
        const bounds = await prepareStartupMainWindow(
          target,
          splashWindow,
          !keepE2EWindowInBackground,
          {
            main: screen.getDisplayMatching(target.getBounds()).id,
            splash: screen.getDisplayMatching(splashWindow.getBounds()).id,
          },
          event => {
            const geometry = event.splash ?? event.main
            const display = geometry ? screen.getDisplayMatching(geometry.bounds) : null
            logStartupStep('startup-window-handoff', event.error ? 'failed' : 'completed', {
              ...event,
              display: display
                ? {
                    id: display.id,
                    scaleFactor: display.scaleFactor,
                    bounds: display.bounds,
                    workArea: display.workArea,
                  }
                : null,
            })
          },
          shouldContinue
        )
        logStartupStep('main-window-show', 'completed')
        return bounds
      },
    })
    if (!shouldContinue()) {
      if (quitting) return
      throw new Error('Startup window handoff was interrupted')
    }
  } catch (error) {
    if (quitting) return
    if (!canPresent()) throw error
    handoffActive = false
    console.warn('[startup-window-handoff] presenting the ready window without animation', error)
    target.setOpacity(1)
    if (!keepE2EWindowInBackground) target.show()
    await splash?.close().catch(closeError => {
      console.warn('[startup-window-handoff] failed to close splash', closeError)
      if (splashWindow && !splashWindow.isDestroyed()) splashWindow.destroy()
    })
  }
  if (!canPresent()) return
  logStartupStep('startup-splash-close', 'completed')
  mainWindowState?.start(target)
  if (!keepE2EWindowInBackground) {
    target.focus()
    target.webContents.focus()
  }
})

const rendererStartupReady = createStartupReadyHandler(async (source: string) => {
  logStartupStep('renderer-startup-ready', 'completed', { source })
  if (process.platform === 'win32') startupTelemetrySuccess.markRendererReady()
  await presentStartupWindow(source)
  if (process.platform !== 'win32') startupTelemetrySuccess.markRendererReady()
  void reportStartupNotices().catch(error => console.warn('[startup] notice failed', error))
  scheduleComputerUseStartup()
})

async function confirmRunningRelease(): Promise<void> {
  if (windowsInstallation) {
    const token = windowsInstallation
    const id = windowsInstallationId(app.getVersion(), token)
    await appUpdates.registerInstalledRelease(id)
    process.env.WEWORK_ACTIVE_RELEASE_ID = id
    await acknowledgeWindowsInstallation(releaseStore, token)
    windowsInstallation = null
  } else if (process.env.WEWORK_ACTIVE_RELEASE_ID) {
    await releaseStore.confirm(process.env.WEWORK_ACTIVE_RELEASE_ID)
  }
  void appUpdates.maintainRollbackSnapshots()
}

async function reportStartupNotices(): Promise<void> {
  if (isShuttingDown()) return
  const parent = mainWindow ?? undefined
  const id = process.env.WEWORK_ACTIVE_RELEASE_ID
  if (id) {
    try {
      const rollback = await releaseStore.startupRollbackNotice(id)
      if (rollback && !isShuttingDown()) {
        await showStartupRollback(rollback, parent)
        await releaseStore.acknowledgeStartupRollback()
      }
    } catch (error) {
      console.warn('[startup] rollback notice failed', error)
    }
  }
  if (
    preferences?.readFailure &&
    !isShuttingDown() &&
    process.env.WEWORK_E2E_SUPPRESS_STARTUP_NOTICES !== '1'
  ) {
    try {
      await showUnreadablePreferences(preferences.readFailure, mainWindow ?? undefined)
    } catch (error) {
      console.warn('[startup] unreadable preferences notice failed', error)
    }
  }
}

async function reactivateMainWindow(): Promise<void> {
  await reactivateWorkbenchWindow(null)
}

async function reactivateWorkbenchWindow(preferredWindow: BrowserWindow | null): Promise<void> {
  if (focusStartupRecoveryIfActive()) return
  if (focusStartupSplashIfActive()) return
  if (isShuttingDown()) return
  if (keepE2EWindowInBackground) {
    e2eForegroundActivationAllowed = true
    app.setActivationPolicy('regular')
    app.show()
    dockVisible = true
  } else {
    await setDockVisible(true)
  }
  const presented = presentWorkbenchWindow(preferredWindow, mainWindow, {
    source: 'workbench-reactivate',
  })
  if (presented && presented === mainWindow) await loadPrimaryDshView()
}

function dispatchTrayAction(action: TrayAction): void {
  if (action.type === 'quit-app') {
    requestApplicationShutdown(() => app.quit())
    return
  }
  void activateTrayAction(action, reactivateMainWindow, readyAction => {
    if (!isShuttingDown()) desktopHostEvents.publish('tray.action', readyAction)
  }).catch(error => {
    console.error('[window] failed to handle tray action', error)
  })
}

/**
 * Resolves the workbench window a menu action should target: the focused
 * workspace/main window, falling back to the most recently focused one.
 */
function applicationMenuWindow(label?: string): BrowserWindow | null {
  if (label) return label === 'main' ? mainWindow : (workspaceWindows.get(label) ?? null)
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && (focused === mainWindow || [...workspaceWindows.values()].includes(focused))) {
    return focused
  }
  return lastFocusedWorkbenchWindow && !lastFocusedWorkbenchWindow.isDestroyed()
    ? lastFocusedWorkbenchWindow
    : mainWindow
}

function menuLabelForWindow(window: BrowserWindow): string {
  return dshWindowLabels.get(window.webContents.id) ?? 'main'
}

/**
 * In-app menu destinations need a visible window. Opening the About page or
 * feedback dialog in a minimized/hidden window would otherwise appear to do
 * nothing, unlike the external link and native panel these actions replace.
 */
function revealApplicationMenuWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

/** Applies the capabilities of the window that currently owns the menu. */
function syncApplicationMenuCapabilities(): void {
  const window = applicationMenuWindow()
  if (!window) {
    applicationMenu?.setCapabilities(EMPTY_APPLICATION_MENU_CAPABILITIES)
    return
  }
  applicationMenu?.setCapabilities(
    menuCapabilities.get(menuLabelForWindow(window)) ?? EMPTY_APPLICATION_MENU_CAPABILITIES
  )
}

function installApplicationMenu(): void {
  applicationMenu = new ApplicationMenu({
    platform: process.platform,
    appName: app.getName(),
    buildMenu: template => Menu.buildFromTemplate(template),
    setApplicationMenu: menu => {
      Menu.setApplicationMenu(menu)
      // Windows and Linux windows are frameless, and Electron never creates a
      // native menu bar in a frameless window (RootView::SetMenu returns early
      // when the window has no frame), so there is nothing to hide. The
      // workbench exposes its own application-menu button instead, while the
      // menu accelerators stay registered and active.
    },
    targetWindow: applicationMenuWindow,
    closeWindow: () => {
      const focused = BrowserWindow.getFocusedWindow()
      return focused && !focused.isDestroyed() ? focused : applicationMenuWindow()
    },
    dispatch: (action: ApplicationMenuAction, window: BrowserWindow) => {
      if (
        (action === APPLICATION_MENU_ACTIONS.closeTab ||
          action === APPLICATION_MENU_ACTIONS.closeCurrent) &&
        BrowserWindow.getFocusedWindow() === processExplorerWindow
      ) {
        processExplorerWindow?.close()
        return
      }
      if (
        action === APPLICATION_MENU_ACTIONS.openAbout ||
        action === APPLICATION_MENU_ACTIONS.openFeedback
      ) {
        revealApplicationMenuWindow(window)
      }
      desktopHostEvents.publish('application-menu.action', {
        action,
        windowLabel: menuLabelForWindow(window),
      })
    },
    refreshWindow: window => {
      // Only run workbench DOM focus detection inside trusted Wework workbench windows;
      // standalone browser windows and extension popups reload natively without script injection.
      if (!dshWindowLabels.has(window.webContents.id)) {
        if (!window.isDestroyed()) window.webContents.reload()
        return
      }
      // Electron's <webview> guest WebContents.isFocused() stays true even after focus returns
      // to the host page (e.g. clicking conversation text or composer), so check the host DOM's
      // document.activeElement to distinguish browser focus from workbench focus accurately.
      void window.webContents
        .executeJavaScript(
          `(() => {
            const active = document.activeElement
            if (!(active instanceof Element)) return false
            const findBar = active.closest('[data-testid="workspace-browser-find-bar"]')
            const label = findBar
              ? findBar.getAttribute('data-browser-find-owner')
              : active.tagName === 'WEBVIEW'
                ? active.getAttribute('data-wework-browser-label')
                : active.closest('[data-testid="workspace-browser-panel"]')?.getAttribute('data-embedded-browser-label')
            // A detached find owner must never redirect a refresh to the entire workbench.
            if (!label) return Boolean(findBar)
            const handled = !window.dispatchEvent(
              new CustomEvent('wework:browser-reload-request', { detail: label, cancelable: true })
            )
            return handled || Boolean(findBar)
          })()`,
          true
        )
        .then(handled => {
          if (!handled && !window.isDestroyed()) window.webContents.reload()
        })
        .catch(() => {
          if (!window.isDestroyed()) window.webContents.reload()
        })
    },
    openDevTools: window => openWindowDevTools(window),
    openLogDirectory: openApplicationLogDirectory,
    openProcessExplorer: openProcessExplorerWindow,
    cleanupComponentCache: cleanupComponentCacheFromMenu,
    showMain: reactivateMainWindow,
    quit: () => requestApplicationShutdown(() => app.quit()),
    openExternal: url => shell.openExternal(url),
    reportError: error => console.error('[application-menu] action failed', error),
  })
  // Bootstrap with the OS locale; the renderer reports the Wework language
  // preference through applicationMenu.setLanguage once it mounts, so the menu
  // follows the in-app language instead of the system locale.
  applicationMenu.setLanguage(app.getLocale())
  syncApplicationMenuCapabilities()
}

/**
 * Offers to reclaim the managed-component blobs that the committed component
 * state no longer references. Every failure surfaces as a native dialog, so the
 * entry never becomes a click that silently does nothing; the menu stays
 * available and the user can retry.
 */
async function cleanupComponentCacheFromMenu(): Promise<void> {
  const window = applicationMenuWindow()
  if (!window || window.isDestroyed()) return
  // The locale bundle is read here rather than outside the boundary: a broken
  // install must still be able to say that the cleanup failed.
  let copy: Record<string, string> = {}
  try {
    copy = await readNativeDialogCopy(nativeDialogLanguage)
    await offerComponentCacheCleanup(window, copy)
  } catch (error) {
    console.error('[component-cache] cleanup failed', error)
    const fallback = fallbackDialogCopy(nativeDialogLanguage)
    await dialog.showMessageBox(window, {
      type: 'error',
      message: copy.component_cache_failed ?? fallback.failed,
      buttons: [copy.component_cache_dismiss ?? fallback.dismiss],
      defaultId: 0,
      cancelId: 0,
    })
  }
}

async function offerComponentCacheCleanup(
  window: BrowserWindow,
  copy: Record<string, string>
): Promise<void> {
  const controller = componentUpdates
  if (!controller) throw new Error('The desktop components are not prepared yet')
  const usage = await controller.componentCacheUsage()
  if (usage.deferred) {
    await dialog.showMessageBox(window, {
      type: 'info',
      message: copy.component_cache_busy,
      buttons: [copy.component_cache_dismiss],
      defaultId: 0,
      cancelId: 0,
    })
    return
  }
  if (usage.directories === 0) {
    await dialog.showMessageBox(window, {
      type: 'info',
      message: copy.component_cache_empty,
      buttons: [copy.component_cache_dismiss],
      defaultId: 0,
      cancelId: 0,
    })
    return
  }
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: copy.component_cache_title,
    detail: nativeDialogTemplate(copy.component_cache_description, {
      count: String(usage.directories),
      size: formatComponentCacheSize(usage.bytes),
    }),
    buttons: [copy.component_cache_dismiss, copy.component_cache_confirm],
    defaultId: 1,
    cancelId: 0,
  })
  if (response !== 1) return
  const reclaimed = await controller.pruneCache()
  // A stage can start while the confirmation is open, which leaves the sweep
  // unfinished. Report that rather than a completed cleanup of zero bytes.
  if (reclaimed.deferred) {
    await dialog.showMessageBox(window, {
      type: 'info',
      message: reclaimed.directories
        ? nativeDialogTemplate(copy.component_cache_partial, {
            size: formatComponentCacheSize(reclaimed.bytes),
          })
        : copy.component_cache_busy,
      buttons: [copy.component_cache_dismiss],
      defaultId: 0,
      cancelId: 0,
    })
    return
  }
  await dialog.showMessageBox(window, {
    type: 'info',
    message: nativeDialogTemplate(copy.component_cache_done, {
      size: formatComponentCacheSize(reclaimed.bytes),
    }),
    buttons: [copy.component_cache_dismiss],
    defaultId: 0,
    cancelId: 0,
  })
}

/** Used only when the locale bundle cannot be read, so the dialog still speaks. */
function fallbackDialogCopy(language: string | undefined): { failed: string; dismiss: string } {
  return (language ?? app.getLocale()).toLowerCase().startsWith('en')
    ? { failed: 'The component cache could not be cleaned up.', dismiss: 'Close' }
    : { failed: '组件缓存清理失败。', dismiss: '关闭' }
}

function nativeDialogTemplate(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce(
    (text, [key, value]) => text.replaceAll(`{{${key}}}`, value),
    template
  )
}

function formatComponentCacheSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function openWindowDevTools(window: BrowserWindow): void {
  const contents = window.webContents
  if (contents.isDestroyed()) return
  contents.openDevTools({ mode: 'detach', activate: true })
}

function createTrayManager(): ElectronTrayManager<Electron.Menu | null, Tray> {
  const resourcesRoot = packagedApplication ? process.resourcesPath : developmentResourcesRoot
  const iconPath = join(resourcesRoot, 'icons', trayIconFilename())
  const trayGuid = trayGuidForApplicationId(applicationId)
  return new ElectronTrayManager({
    createTray: () => new Tray(createTrayIcon(nativeImage, iconPath), trayGuid),
    buildMenu: template => Menu.buildFromTemplate(template as MenuItemConstructorOptions[]),
    dispatchAction: dispatchTrayAction,
    applyIcon: (tray, state) => {
      tray.setImage(
        createTrayIcon(nativeImage, iconPath, state.usageTitle, process.platform, {
          runningCount: state.runningCount,
          showRunningStatus: state.showRunningStatus,
        })
      )
      tray.setTitle('')
    },
  })
}

function recordStartupFailure(error: unknown, source: string): void {
  lastStartupFailure = startupFailureSnapshot(error, {
    source,
    stage: startupProgress.currentUpdate()?.stage.id,
  })
  runtimeError = lastStartupFailure.message
  runtimePhase = 'failed'
  console.error('[startup] failure', lastStartupFailure)
  notifyRuntimeChanged()
}

async function startupDiagnosticsText(): Promise<string> {
  const bootstrapLogPath = mainProcessLog.startupBootstrapPath
  await Promise.allSettled([
    mainProcessLog.flush(),
    startupRendererLog.flush(),
    runtimeDiagnosticsLog.flush(),
    localWorkspaceCatalogLog.flush(),
  ])
  return buildStartupDiagnostics({
    appName: app.getName(),
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    logDirectories: runtimeLogDirectories,
    extraLogPaths: bootstrapLogPath ? [bootstrapLogPath] : [],
    progress: {
      current: startupProgress.currentUpdate(),
      history: startupProgress.history(),
    },
    failure: lastStartupFailure,
    runtimeError,
    runtimeState: desktopRuntime?.diagnostics() ?? null,
  })
}

function installIpc(): void {
  function requirePortableHistory(event: Electron.IpcMainInvokeEvent) {
    const origin = desktopRuntime ? new URL(desktopRuntime.coreDshUrl()).origin : null
    if (
      !portableHistory ||
      !origin ||
      event.sender !== mainWindow?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin
    ) {
      throw new Error('Synchronized history requires the Wework main window')
    }
    return portableHistory
  }
  protocol.handle(PREVIEW_SCHEME, serveWorkspacePreview)
  ipcMain.on('workspace:preview', (event, input) => {
    const [port] = event.ports
    if (!port) return
    if (
      !desktopRuntime ||
      !dshWindowLabels.has(event.sender.id) ||
      event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== new URL(desktopRuntime.coreDshUrl()).origin
    )
      return port.close()
    void registerWorkspacePreview(port, new URL(event.senderFrame.url).origin, input)
  })
  ipcMain.handle('portable-history:list', (event, input: unknown) =>
    requirePortableHistory(event).list(input)
  )
  ipcMain.handle('portable-history:read', (event, input: unknown) =>
    requirePortableHistory(event).read(input)
  )
  ipcMain.handle('clipboard:write-text', (event, text: unknown) => {
    if (!dshWindowLabels.has(event.sender.id) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Clipboard write requires a Wework main frame')
    }
    if (typeof text !== 'string') throw new Error('Clipboard text must be a string')
    const startedAt = performance.now()
    try {
      clipboard.writeText(text)
      return Math.round(performance.now() - startedAt)
    } catch (error) {
      console.warn('[clipboard-write] Native write failed', {
        elapsedMs: Math.round(performance.now() - startedAt),
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      throw error
    }
  })
  ipcMain.on('window:browser-open-target', (event, id, target) => {
    const label = dshWindowLabels.get(event.sender.id)
    if (
      !label ||
      event.senderFrame !== event.sender.mainFrame ||
      !desktopRuntime ||
      typeof id !== 'string' ||
      !id ||
      (target !== null &&
        (typeof target?.surfaceId !== 'string' ||
          !target.surfaceId ||
          typeof target.baseLabel !== 'string' ||
          !target.baseLabel.startsWith('workspace-browser-') ||
          typeof target.active !== 'boolean' ||
          typeof target.visible !== 'boolean'))
    )
      return
    try {
      if (new URL(event.senderFrame.url).origin !== new URL(desktopRuntime.coreDshOrigin()).origin)
        return
    } catch {
      // The runtime can already be stopped while its renderer is releasing panes.
      return
    }
    embeddedBrowser?.openTargets.update(label, id, target)
  })
  ipcMain.handle(
    'window:smart-app',
    (event, action: unknown, installationId: unknown, detail: unknown) => {
      const label = dshWindowLabels.get(event.sender.id)
      if (
        !desktopRuntime ||
        !label ||
        (label !== 'main' && !label.startsWith('workspace-')) ||
        labeledWindow(label)?.webContents !== event.sender ||
        event.senderFrame !== event.sender.mainFrame ||
        new URL(event.senderFrame.url).origin !== new URL(desktopRuntime.coreDshUrl()).origin
      )
        throw new Error('Invalid Smart app window operation')
      if (action === 'restore') {
        const unused = smartAppWindows.restore(event.sender.id, installationId, detail)
        if (label === 'main') smartAppWindows.setMainReady(true)
        notifyUnusedSmartApps(unused)
        return
      }
      if (action === 'release-tabs' || (action === 'unused' && label === 'main')) {
        if (
          !Array.isArray(installationId) ||
          !installationId.every(id => typeof id === 'string' && id.trim())
        )
          throw new Error('Invalid Smart app window snapshot')
        const manager = smartApps
        if (!manager) throw new Error('Smart app manager is unavailable')
        if (label !== 'main') {
          notifyUnusedSmartApps(
            installationId.filter(id => smartAppWindows.release(event.sender.id, id))
          )
          return { stopped: [], failed: [] }
        }
        const frame = event.senderFrame
        const batch = detail
        const progress =
          typeof batch === 'string'
            ? (completed: string[], stopped: string[]) => {
                try {
                  if (
                    event.sender.isDestroyed() ||
                    frame.detached ||
                    frame !== event.sender.mainFrame
                  )
                    return
                  frame.send('window:smart-apps-cleaned', batch, completed, stopped)
                } catch (error) {
                  console.error(
                    '[workspace-window] Failed to deliver Smart app cleanup progress',
                    error
                  )
                }
              }
            : undefined
        return smartAppWindows.stopUnused(
          installationId,
          id => manager.stop(id, 'unused'),
          progress,
          action === 'release-tabs' ? event.sender.id : undefined
        )
      }
      if (action === 'forget-tabs')
        return smartAppWindows.forgetTabs(event.sender.id, installationId)
      if (typeof installationId !== 'string' || !installationId.trim())
        throw new Error('Invalid Smart app ID')
      if (action === 'retain') {
        if (detail !== undefined && (typeof detail !== 'string' || !detail.trim()))
          throw new Error('Invalid Smart app tab')
        return smartAppWindows.retainForLaunch(event.sender.id, installationId, detail)
      }
      if (action === 'retain-preview' || action === 'release-preview') {
        const previewId = detail
        if (typeof previewId !== 'string' || !previewId.trim())
          throw new Error('Invalid preview ID')
        if (action === 'retain-preview') {
          smartAppWindows.retainPreview(event.sender.id, installationId, previewId)
          return smartAppWindows.exclusivePreview(event.sender.id, installationId, previewId)
        }
        if (!smartAppWindows.releasePreview(event.sender.id, installationId, previewId))
          return false
      } else if (
        action === 'release' &&
        !smartAppWindows.release(event.sender.id, installationId)
      ) {
        return false
      }
      if (action === 'release' || action === 'release-preview') {
        // Keep close/reopen ordered in the primary renderer's current Web Lock.
        // A detached renderer can disappear as soon as it closes the last tab.
        if (label === 'main' && smartAppWindows.claimCleanup(installationId)) return true
        notifyUnusedSmartApps([installationId])
        return false
      }
      if (action === 'cleaned' && label === 'main') return smartAppWindows.cleaned(installationId)
      if (action === 'abandon-launch') {
        if (desktopRuntime.workbenchRuntime(`smart-app:${installationId}`)) return
        return smartAppWindows.abandonLaunch(event.sender.id, installationId)
      }
      if (action === 'confirm-stop') {
        if (!smartAppWindows.confirmStop(event.sender.id, installationId)) return null
        // A different window or preview may already be using a new runtime.
        return desktopRuntime.workbenchRuntime(`smart-app:${installationId}`)
          ? 'restarted'
          : 'stopped'
      }
      throw new Error('Unknown Smart app window operation')
    }
  )
  ipcMain.handle('window:get-workbench-activity', event => {
    if (!dshWindowLabels.has(event.sender.id) || event.senderFrame !== event.sender.mainFrame)
      throw new Error('Workbench activity requires a Wework main frame')
    const window = BrowserWindow.fromWebContents(event.sender)
    return window ? workbenchWindowActivity(window) : 'hidden'
  })
  if (process.env.VITE_WEWORK_E2E === 'true' && process.env.WEWORK_E2E_CONTROL_URL) {
    const downloadsPath = process.env.WEWORK_E2E_DOWNLOADS_DIR?.trim()
    if (downloadsPath) {
      app.setPath('downloads', resolve(downloadsPath))
      void desktopDownloadPolicy.prepare()
    }
    ipcMain.handle('e2e:runtime-request', (event, input) => {
      if (!dshWindowLabels.has(event.sender.id) || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Runtime verification requires a Wework main frame')
      }
      return completeE2ERuntimeControl(process.env, input, url =>
        dshBrowserAuthenticationCookies(session.defaultSession, url)
      )
    })
  }
  ipcMain.handle('startup-recovery:retry', event => {
    assertStartupRecoverySender(event.sender.id, startupSplashWindow?.webContents.id ?? null)
    logStartupStep('startup-recovery-retry', 'started')
    return requiredStartupRecovery().run('retry')
  })
  ipcMain.handle('startup-recovery:recover-workbench', event => {
    assertStartupRecoverySender(event.sender.id, startupSplashWindow?.webContents.id ?? null)
    logStartupStep('startup-recovery-workbench', 'started')
    return requiredStartupRecovery().repairStartup(startupDataFailure)
  })
  ipcMain.handle('startup-recovery:reset-app-state', event => {
    assertStartupRecoverySender(event.sender.id, startupSplashWindow?.webContents.id ?? null)
    logStartupStep('startup-recovery-app-state', 'started')
    return requiredStartupRecovery().run('app-state')
  })
  ipcMain.handle('startup-recovery:disable-plugin', (event, name: unknown) => {
    assertStartupRecoverySender(event.sender.id, startupSplashWindow?.webContents.id ?? null)
    if (typeof name !== 'string' || !name.trim()) throw new Error('Plugin name is required')
    return requiredStartupRecovery().disablePlugin(name)
  })
  ipcMain.handle('startup-diagnostics:copy', async event => {
    assertStartupRecoverySender(event.sender.id, startupSplashWindow?.webContents.id ?? null)
    const text = await startupDiagnosticsText()
    clipboard.writeText(text)
    logStartupStep('startup-diagnostics-copy', 'completed', { characters: text.length })
    return { ok: true, characters: text.length }
  })
  ipcMain.handle('startup-diagnostics:open-logs', async event => {
    assertStartupRecoverySender(event.sender.id, startupSplashWindow?.webContents.id ?? null)
    logStartupStep('startup-diagnostics-open-logs', 'started')
    try {
      await openApplicationLogDirectory()
      logStartupStep('startup-diagnostics-open-logs', 'completed')
      return { ok: true }
    } catch (error) {
      logStartupStep('startup-diagnostics-open-logs', 'failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  })
  ipcMain.handle('cloud-credentials:prepare-authorization', async (_event, apiBaseUrl: unknown) => {
    try {
      return {
        ok: true,
        value: await requiredCloudCredentials().prepareAuthorization(
          requiredText(apiBaseUrl, 'apiBaseUrl')
        ),
      }
    } catch (error) {
      return cloudCredentialFailure(error)
    }
  })
  ipcMain.handle('cloud-credentials:claim-authorization', async (_event, input: unknown) => {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new CloudCredentialError('request_failed', 'Authorization input is invalid')
      }
      const value = input as Record<string, unknown>
      return {
        ok: true,
        value: await requiredCloudCredentials().claimAuthorization({
          authorizationId: requiredText(value.authorizationId, 'authorizationId'),
          sessionId: requiredText(value.sessionId, 'sessionId'),
          pollToken: requiredText(value.pollToken, 'pollToken'),
        }),
      }
    } catch (error) {
      return cloudCredentialFailure(error)
    }
  })
  ipcMain.handle(
    'cloud-credentials:commit-authorization',
    async (_event, authorizationId: unknown, ownerUserId: unknown) => {
      try {
        if (typeof ownerUserId !== 'number') throw new Error('Cloud credential owner is invalid')
        const value = await changePortableCredentials(() =>
          requiredCloudCredentials().commitAuthorization(
            requiredText(authorizationId, 'authorizationId'),
            ownerUserId
          )
        )
        if (preferences instanceof DevelopmentPreferencesStore)
          preferences.authorizationCommitted(ownerUserId, requiredCloudCredentials())
        return { ok: true, value }
      } catch (error) {
        return cloudCredentialFailure(error)
      }
    }
  )
  ipcMain.handle(
    'cloud-credentials:discard-authorization',
    async (_event, authorizationId: unknown) => {
      try {
        return {
          ok: true,
          value: await requiredCloudCredentials().discardAuthorization(
            requiredText(authorizationId, 'authorizationId')
          ),
        }
      } catch (error) {
        return cloudCredentialFailure(error)
      }
    }
  )
  ipcMain.handle(
    'cloud-credentials:refresh-access-token',
    async (_event, apiBaseUrl: unknown, expectedUserId: unknown) => {
      try {
        if (typeof expectedUserId !== 'number') throw new Error('Cloud credential owner is invalid')
        return {
          ok: true,
          value: await requiredCloudCredentials().refreshAccessToken(
            requiredText(apiBaseUrl, 'apiBaseUrl'),
            expectedUserId
          ),
        }
      } catch (error) {
        return cloudCredentialFailure(error)
      }
    }
  )
  ipcMain.handle(
    'plugin-auth:configure',
    async (_event, apiBaseUrl: unknown, accountToken: unknown) => {
      try {
        const value = await pluginNativeAuthorization.configure(
          requiredText(apiBaseUrl, 'apiBaseUrl'),
          requiredText(accountToken, 'accountToken')
        )
        return { ok: true, value }
      } catch (error) {
        return cloudCredentialFailure(error)
      }
    }
  )
  ipcMain.handle('cloud-credentials:clear', async () => {
    const clear = changePortableCredentials(() => requiredCloudCredentials().disconnect())
    await Promise.all([clear, pluginNativeAuthorization.clear()])
  })
  ipcMain.handle('runtime:get-state', () => ({
    ...(desktopRuntime?.state() ?? {
      coreDshUrl: null,
      executorConfigured: false,
      workbenchRuntimeCount: 0,
      ready: false,
    }),
    phase: runtimePhase,
    ready:
      runtimePhase === 'ready' && runtimeError === null && desktopRuntime?.state().ready === true,
    error: runtimeError,
    rendererHealth: rendererHealth.snapshot(),
  }))
  ipcMain.handle('runtime:reload-dsh', async () => {
    if (runtimePhase === 'ready' && primaryDshLoaded && mainWindow) {
      mainWindow.webContents.reload()
      return
    }
    await startDesktopRuntime()
  })
  ipcMain.handle('runtime:list-execution-environments', async () => {
    const [runtime, pythonStatus] = await Promise.all([
      electronNodeRuntime(),
      managedPythonRuntime().then(python => python.status()),
    ])
    const configuredPath = await configuredNodePath()
    return [
      {
        ...runtime.status,
        configuredPath,
        restartRequired:
          configuredPath !== (runtime.status.source === 'configured' ? runtime.status.path : null),
      },
      pythonStatus,
    ]
  })
  ipcMain.handle('runtime:ensure-python', async () => {
    const pythonRuntime = await managedPythonRuntime()
    if (!pythonRuntimeEnabled) {
      return pythonRuntime.status()
    }
    return pythonRuntime.ensure({ manual: true })
  })
  ipcMain.handle('runtime:choose-node-executable', async () => {
    const options: OpenDialogOptions = {
      title: 'Select Node.js executable',
      properties: ['openFile'],
    }
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options)
    const path = result.filePaths[0]
    if (result.canceled || !path) return null
    const version = await readNodeVersion(path)
    await requiredPreferences().update({ nodeExecutablePath: path })
    return { path, version }
  })
  ipcMain.handle('runtime:use-builtin-node', async () => {
    await requiredPreferences().update({ nodeExecutablePath: null })
  })
  ipcMain.handle('runtime:resolve-proxy', async (_event, targetUrl: string) =>
    resolveSystemProxy(session.defaultSession, targetUrl)
  )
}

async function shutdown(): Promise<void> {
  await traceShutdownStep('main-window-state', () => mainWindowState?.stop()).catch(error => {
    console.error('[window-state] Failed to save main window geometry during shutdown', error)
  })
  pluginDevelopmentChildRuntime?.stopWatcher()
  await traceShutdownStep('child-runtime-stopping', () =>
    pluginDevelopmentChildRuntime?.writeState('stopping')
  )
  await traceShutdownStep('performance-recording', async () => {
    await performanceRecorder?.stop().catch(error => {
      console.error('[performance] Failed to flush performance recording during shutdown', error)
    })
    performanceRecorder = null
  })
  await traceShutdownStep('log-retention', () => logRetention.stop())
  await traceShutdownStep('mcp-apps', async () => {
    try {
      const results = await settleMcpAppCleanup(mcpAppCleanups)
      for (const result of results) {
        if (result.status === 'rejected')
          console.error('[Wework] MCP App shutdown cleanup failed', result.reason)
      }
    } catch (error) {
      console.error('[Wework] MCP App shutdown cleanup timed out', { name: (error as Error).name })
    }
    mcpAppCleanups.clear()
    mcpAppRuntime?.dispose()
    mcpAppRuntime = null
    cloudModelRuntime?.dispose()
    cloudModelRuntime = null
  })
  systemResume.stop()
  systemSleep.stop()
  trayNativeStatus?.stop()
  trayNativeStatus = null
  // Keep the tray alive until process exit. Explicit destruction removes the
  // macOS status item's saved position, undoing menu bar manager placement.
  disposeWorkspaceWindows()
  disposeSystemDragWindow()
  popoutWindow?.destroy()
  popoutWindow = null
  popoutWindowCreationPromise = null
  popoutWindowReadyPromise = null
  popoutWindowMode = 'composer'
  popoutShortcut?.dispose()
  popoutShortcut = null
  browserAnnotations = null
  const stoppedServices = await Promise.allSettled([
    traceShutdownStep('browser-manager', () => embeddedBrowser?.stop()),
    traceShutdownStep('model-diagnostics', () => modelDiagnosticsServer?.stop()),
    traceShutdownStep('browser-bridge', async () => {
      const target = embeddedBrowserBridge
      await target?.stop()
      if (embeddedBrowserBridge === target) embeddedBrowserBridge = null
    }),
    traceShutdownStep('control-bridge', async () => {
      const target = desktopControlBridge
      await target?.stop()
      if (desktopControlBridge === target) desktopControlBridge = null
    }),
    traceShutdownStep('computer-use', async () => {
      const target = computerUse
      await target?.stop()
      if (computerUse === target) computerUse = null
    }),
    traceShutdownStep('appshots', async () => {
      const target = appshots
      await target?.stop()
      if (appshots === target) appshots = null
    }),
    traceShutdownStep('plugin-development', async () => {
      const target = pluginDevelopment
      await target?.stop()
      if (pluginDevelopment === target) pluginDevelopment = null
    }),
    traceShutdownStep('desktop-runtime', () => desktopRuntime?.stop()),
  ])
  await traceShutdownStep('workspace-catalog-log', () => localWorkspaceCatalogLog.flush()).catch(
    () => {
      console.warn('[Wework] Failed to flush local workspace catalog diagnostics')
    }
  )
  await traceShutdownStep('executor-transport-log', () =>
    executorTransportDiagnosticsLog.flush()
  ).catch(() => {
    console.warn('[Wework] Failed to flush executor transport diagnostics')
  })
  const stopFailures = stoppedServices.filter(result => result.status === 'rejected')
  if (stopFailures.length)
    throw new AggregateError(
      stopFailures.map(result => result.reason),
      'Desktop services did not stop cleanly'
    )
  await traceShutdownStep('child-runtime-stopped', () =>
    pluginDevelopmentChildRuntime?.writeState('stopped')
  )
  await openAiCatalog.flush()
}

function requestApplicationShutdown(exit: () => void): void {
  void applicationShutdown.requestExit(exit)
}

/** The development terminal owns the final exit, including after a vetoed Quit. */
export function stopDevelopmentApp(): Promise<void> {
  return applicationShutdown.requestExit(() => undefined)
}

async function closeLocalStores(): Promise<void> {
  const results = await Promise.allSettled([preferences?.close(), rendererStorage?.close()])
  const failed = results.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}

function prepareApplicationShutdown(keepStartupSplash = false): Promise<void> {
  return applicationShutdown.prepare(keepStartupSplash)
}

function smartAppRuntimeHost(): SmartAppRuntimeHost | null {
  const runtime = desktopRuntime
  if (!runtime) return null
  return {
    open: launch => runtime.openWorkbenchRuntime(launch),
    close: tabId => runtime.closeWorkbenchRuntime(tabId),
    runtime: id => runtime.workbenchRuntime(id),
    unregister: async (route, token) => {
      const result = await runtime.requestExecutor<{ unregistered: boolean }>(
        `runtime.${route}.unregister`,
        { token }
      )
      if (result?.unregistered !== true)
        throw new Error('Smart app route release was not confirmed')
    },
  }
}

function downloadsDirectory(): string {
  return resolveDownloadsDirectory(
    name => app.getPath(name),
    (error, fallbackPath) => {
      console.warn(
        `[downloads] system Downloads folder is unavailable; using ${fallbackPath}`,
        error
      )
    }
  )
}

async function requireTemporaryConnectionAccount(expected: string): Promise<void> {
  const current = await desktopRuntime?.requestExecutor<{ accountKey: string }>(
    'runtime.connections.packages',
    { accountOnly: true }
  )
  if (current?.accountKey !== expected)
    throw new Error('Temporary connection approval account changed')
}

async function configureDesktopRuntime(): Promise<void> {
  if (desktopRuntime) return
  await rendererStorage?.validate()
  logStartupStep('runtime-configure', 'started')
  logStartupStep('desktop-environment', 'started')
  const environment = await desktopEnvironment()
  startupRuntimeEnvironment = environment
  logStartupStep('desktop-environment', 'completed')
  if (!pluginDevelopmentInstance && !pluginDevelopment) {
    pluginDevelopment = new PluginDevelopmentManager({
      bundledComponentDirectory: bundledComponentDirectory(process.env, app.getPath('userData')),
      ...currentElectronLaunch(),
      environment,
      userDataDirectory: app.getPath('userData'),
      confirmInstall: request =>
        confirmCoreDshPluginInstall(request, mainWindow, nativeDialogLanguage),
      onStateChanged: state => {
        desktopHostEvents.publish(
          'plugin-development.state',
          state as unknown as Record<string, unknown>
        )
      },
      onProjectClassificationChanged: classification => {
        desktopHostEvents.publish(
          'plugin-development.project-classification',
          classification as unknown as Record<string, unknown>
        )
      },
    })
  }
  if (!preferences) throw new Error('Desktop preferences are unavailable')
  if (!rendererStorage) throw new Error('Renderer storage is unavailable')
  logStartupStep('runtime-preferences-read', 'started')
  const { preferences: codexSubscriptionPreferences, readable: codexPreferenceReadable } =
    await preferences.readSnapshot()
  if (codexPreferenceReadable) void desktopDownloadPolicy.update(codexSubscriptionPreferences)
  logStartupStep('runtime-preferences-read', 'completed')
  // The Electron PreferencesStore returns raw JSON without normalization, so an
  // absent field (e.g. a fresh install or a user who never toggled it) must fall
  // back to the default (enabled) rather than being treated as disabled.
  const hasCodexSubscriptionField = Object.prototype.hasOwnProperty.call(
    codexSubscriptionPreferences,
    'localCodexSubscriptionEnabled'
  )
  const codexSubscriptionEnabled = hasCodexSubscriptionField
    ? codexSubscriptionPreferences.localCodexSubscriptionEnabled === true
    : true
  environment.WEWORK_CODEX_SUBSCRIPTION_ENABLED = codexPreferenceReadable
    ? codexSubscriptionEnabled
      ? 'true'
      : 'false'
    : 'unavailable'
  const feedback = new FeedbackBundleManager({
    appVersion: () => app.getVersion(),
    cacheDirectory: join(app.getPath('userData'), 'cache'),
    downloadsDirectory,
    logDirectories: runtimeLogDirectories,
    captureScreenshot: () => captureFeedbackScreenshot(mainWindow),
    channel: new FeedbackChannel(environment.VITE_WEWORK_FEEDBACK_URL),
    diagnosticsDirectories: [join(app.getPath('userData'), 'diagnostics')],
    childLogDirectories: [
      {
        prefix: 'codex',
        directory: join(
          environment.WEGENT_CODEX_HOME?.trim() || join(executorHome, 'codex'),
          'log'
        ),
      },
      {
        prefix: 'claude',
        directory: join(
          environment.WEGENT_CLAUDE_HOME?.trim() || join(homedir(), '.claude'),
          'logs'
        ),
      },
    ],
  })
  const secureStorage = new SecureValueStore(app.getPath('userData'))
  const modelDataDirectory = realModelProfile || app.getPath('userData')
  const modelConfiguration = new ModelConfigurationStore(
    join(protectedCredentialDirectory(modelDataDirectory), 'model-connections'),
    realModelProfile ? new SecureValueStore(realModelProfile, undefined, true) : secureStorage,
    realModelProfile ? undefined : join(modelDataDirectory, 'model-connections'),
    Boolean(realModelProfile)
  )
  cloudModelRuntime = new CloudModelRuntime(
    () => readCloudConnection(rendererStorage!),
    async (apiBaseUrl, expectedUserId) =>
      (await requiredCloudCredentials().refreshAccessToken(apiBaseUrl, expectedUserId)).accessToken
  )
  const weworkSync = createWeworkSyncAccountAccess(
    () => readCloudConnection(rendererStorage!),
    (apiBaseUrl, owner) => requiredCloudCredentials().verifyCredentialOwner(apiBaseUrl, owner),
    async (apiBaseUrl, owner) => {
      const credential = await requiredCloudCredentials().refreshAccessToken(apiBaseUrl, owner)
      return `${credential.tokenType} ${credential.accessToken}`
    },
    requestWeworkSync,
    () => (portableCredentialWrites ? null : portableAccountEpoch)
  )
  portableHistory = createPortableHistoryReader(weworkSync)
  const readModelProxyConfig = async () => {
    const entries = await rendererStorage!.read()
    const raw = entries[LOCAL_PROXY_SETTINGS_STORAGE_KEY]
    return storedLocalProxyConfig(raw ? JSON.parse(raw) : {})
  }
  const modelProxyResolver = (config: ReturnType<typeof storedLocalProxyConfig>) => {
    if (config.mode === 'custom') return async () => normalizeLocalProxyUrl(config.proxyUrl) || null
    if (config.mode === 'direct') return async () => null
    return (url: string) => resolveSystemProxy(session.defaultSession, url)
  }
  const requestLocalRuntime = (method: string, params: Record<string, unknown>) => {
    if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
    return desktopRuntime.requestExecutor(method, params)
  }
  const createPersonalTask = (createParams: Record<string, unknown>) =>
    weworkSync.withVerifiedAccount(accountScope => {
      if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
      return desktopRuntime.createScopedPersonalTask(accountScope, createParams)
    })
  const sendPersonalMessage = (sendParams: Record<string, unknown>) =>
    weworkSync.withVerifiedAccount(accountScope => {
      if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
      return desktopRuntime.sendScopedPersonalMessage(accountScope, sendParams)
    })
  const modelRuntimeRequest = new ModelRuntimeRequest(
    modelConfiguration,
    {
      request: requestLocalRuntime,
      createPersonalTask,
      sendPersonalMessage,
      dispose: () => {},
    },
    input => cloudModelRuntime!.transport(input),
    async (targetUrl, trace) => {
      const config = await trace.run('proxy-settings', readModelProxyConfig)
      const resolve = modelProxyResolver(config)
      return config.mode === 'system'
        ? trace.run('system-proxy', () => resolve(targetUrl))
        : resolve(targetUrl)
    },
    process.env.VITE_WEWORK_E2E === 'true'
      ? event => console.debug('[native-model-request] ' + JSON.stringify(event))
      : undefined
  )
  embeddedBrowser = new EmbeddedBrowserManager(
    app.getPath('userData'),
    event => {
      desktopHostEvents.publish('browser.event', { ...event })
    },
    openSchemeInMainWindow,
    desktopDownloadPolicy,
    contentsId => dshWindowLabels.get(contentsId) ?? null,
    label => browserAnnotations?.isActive(label) === true,
    (label, next) =>
      next ? browserAnnotations?.moveLabel(label, next) : browserAnnotations?.closeLabel(label)
  )
  const trustedPasswordWindow = (owner: Electron.WebContents) =>
    !!desktopRuntime &&
    !owner.isDestroyed() &&
    dshWindowLabels.has(owner.id) &&
    URL.canParse(owner.getURL()) &&
    new URL(owner.getURL()).origin === new URL(desktopRuntime.coreDshUrl()).origin
  new BrowserPasswords(
    embeddedBrowser,
    app.getPath('userData'),
    async () => {
      if (portableCredentialWrites || !rendererStorage) throw new Error('Account is changing')
      const connection = (await readCloudConnection(rendererStorage)) as {
        apiBaseUrl: string
      } | null
      if (!connection) return 'local'
      return (await weworkSync.accountScope(connection.apiBaseUrl)).accountScope
    },
    trustedPasswordWindow,
    event => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (trustedPasswordWindow(window.webContents))
          window.webContents.send('browser-password:event', event)
      }
    },
    async () => (await readNativeDialogCopy(nativeDialogLanguage)).browser_password_auth_reason
  )
  configureBrowserGuestSession(session.fromPartition(EMBEDDED_BROWSER_PARTITION), embeddedBrowser)
  browserAnnotations = new BrowserAnnotationController({
    browser: embeddedBrowser,
    language: () => nativeDialogLanguage ?? app.getLocale(),
    publish: state => {
      embeddedBrowser?.setAnnotationActivity(
        state.label,
        state.mode !== 'off' || state.comments.length > 0
      )
      desktopHostEvents.publish(
        'browser.annotation-state',
        state as unknown as Record<string, unknown>
      )
    },
  })
  embeddedBrowserBridge = new EmbeddedBrowserBridge(
    embeddedBrowser,
    environment.WEGENT_EXECUTOR_HOME?.trim() || join(app.getPath('home'), '.wework'),
    async () => (await preferences?.read())?.browserFullControl === true
  )
  startupProgress.report('services')
  logStartupStep('embedded-browser-bridge', 'started')
  try {
    environment.WEWORK_EMBEDDED_BROWSER_BRIDGE_RUNTIME_FILE = await embeddedBrowserBridge.start()
    Object.assign(environment, embeddedBrowserBridge.environment())
    logStartupStep('embedded-browser-bridge', 'completed')
  } catch (error) {
    console.warn('[browser] Browser bridge is unavailable', error)
    logStartupStep('embedded-browser-bridge', 'failed')
  }
  const instanceId = desktopControlInstanceId()
  const diagnosticsRoot = join(app.getPath('userData'), 'diagnostics')
  const rendererDiagnostics = new LiveRendererDiagnostics(
    () => mainWindow?.webContents ?? null,
    diagnosticsRoot
  )
  const processDiagnostics = new LiveProcessDiagnostics(
    diagnosticsRoot,
    app.getPath('logs'),
    () => ({
      renderer: mainWindow?.webContents.getOSProcessId(),
      executor: desktopRuntime?.diagnostics().executorPid,
    })
  )
  desktopControlBridge = new WeworkDesktopControlBridge({
    instanceId,
    feedback: feedback.channel,
    diagnostics: async input => {
      if (input.action === 'feedback-destination') return feedback.channel.destination()
      if (input.action === 'feedback-receipt') {
        const { projectId, destinationId, reportId } = input as Record<string, string>
        return feedback.channel.lookup({ projectId, destinationId }, reportId)
      }
      if (input.action === 'submit-feedback-report') {
        const window = mainWindow
        if (!window || window.isDestroyed()) throw new Error('The Wework window is unavailable')
        const { projectId, destinationId, reportId, title, description } = input as Record<
          string,
          string
        >
        const target = { projectId, destinationId }
        const host = feedback.channel.confirmationHost(target)
        const confirmed = await confirmFeedback(
          window,
          { host, projectId, title, description, bundle: acceptsBundle(target) },
          nativeDialogLanguage
        )
        if (!confirmed) return { state: 'cancelled' }
        return feedback.submitReport(target, reportId, title, description)
      }
      if (input.action === 'inspect-conversation') {
        if (!desktopRuntime) throw new Error('The local Executor is unavailable')
        return desktopRuntime.requestExecutor('runtime.tasks.inspect_live_diagnostics', {
          taskId: input.taskId,
        })
      }
      if (input.action === 'status') {
        return {
          instanceId,
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          mainPid: process.pid,
          rendererPid: mainWindow?.webContents.getOSProcessId() ?? null,
          executorPid: desktopRuntime?.diagnostics().executorPid ?? null,
          electronProcesses: app.getAppMetrics().map(({ pid, type, cpu, memory }) => ({
            pid,
            type,
            cpuPercent: cpu.percentCPUUsage,
            workingSetKiB: memory.workingSetSize,
          })),
        }
      }
      return input.target === 'renderer' && (input.action === 'record' || input.action === 'heap')
        ? rendererDiagnostics.dispatch(input)
        : processDiagnostics.dispatch(input)
    },
    instanceKind: pluginDevelopmentInstance ? 'core-dsh-plugin-development' : 'main',
    displayName:
      process.env.WEWORK_PLUGIN_DEVELOPMENT_TITLE?.trim() ||
      developmentDockIdentity?.displayName ||
      'Wework',
    projectRoot: process.env.WEWORK_PLUGIN_DEVELOPMENT_ROOT?.trim() || null,
    registryDirectory: desktopControlRegistryDirectory(),
    window: () => mainWindow,
    installPlugin: async projectRoot => {
      if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
      const { target, ...identity } = await prepareConnectionPluginPackage(
        projectRoot,
        join(app.getPath('userData'), 'connection-packages')
      )
      await desktopRuntime.installCoreDshPlugin(target, identity)
      scheduleCoreDshRestart()
      return identity
    },
    smartApps: () => smartApps,
    ensurePython: pythonRuntimeEnabled
      ? async () => (await managedPythonRuntime()).ensure()
      : undefined,
    pythonDownloads: pythonRuntimeEnabled ? pythonRuntimeDownloads : undefined,
    pythonStatus: pythonRuntimeEnabled
      ? async () => (await managedPythonRuntime()).status()
      : undefined,
    resolvePython: pythonRuntimeEnabled
      ? async (pluginRoot, allowSystemFallback, prepare) =>
          (await managedPythonRuntime()).resolvePluginPython(
            pluginRoot,
            allowSystemFallback,
            prepare
          )
      : undefined,
    prewarmPython: pythonRuntimeEnabled
      ? async () => (await managedPythonRuntime()).prewarm()
      : undefined,
    ...(process.env.VITE_WEWORK_E2E === 'true' && process.env.WEWORK_E2E_CONTROL_URL
      ? { devtools: new VerificationDevtools(() => webContents.getAllWebContents()) }
      : {}),
  })
  const diagnosticsRecordPath = desktopControlBridge.diagnosticsRecordPath()
  if (diagnosticsRecordPath) environment.WEWORK_DIAGNOSTICS_MCP_FILE = diagnosticsRecordPath
  logStartupStep('desktop-control-bridge', 'started')
  if (pythonRuntimeEnabled) {
    // Executors inherit the Python capability only after its listener is ready.
    try {
      await desktopControlBridge.start()
      Object.assign(environment, desktopControlBridge.environment())
      logStartupStep('desktop-control-bridge', 'completed')
    } catch (error) {
      console.warn('[desktop-control] Desktop control and plugin Python are unavailable', error)
      logStartupStep('desktop-control-bridge', 'failed')
    }
  } else {
    startStartupMaintenance('desktop control bridge', async () => {
      await desktopControlBridge!.start()
      logStartupStep('desktop-control-bridge', 'completed')
    })
  }
  const computerUsePanel = new ComputerUsePanel(() => nativeDialogLanguage ?? app.getLocale())
  const permissionGuide = new ComputerUseGuide(
    () => nativeDialogLanguage ?? app.getLocale(),
    undefined,
    () => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) mainWindow.focus()
    }
  )
  computerUse = new ComputerUseService(
    environment.WEGENT_EXECUTOR_HOME?.trim() || join(app.getPath('home'), '.wework'),
    process.platform,
    90_000,
    (currentTool, paused, pendingApp) => {
      if (currentTool === 'list_windows' && process.env.VITE_WEWORK_E2E === 'true') {
        console.info(
          '[computer-use] Host window geometry ' +
            JSON.stringify({
              pid: process.pid,
              bounds: mainWindow?.getBounds(),
              focused: mainWindow?.isFocused(),
            })
        )
      }
      desktopHostEvents.publish('computerUse.changed', { currentTool, paused, pendingApp })
    },
    new ComputerUsePreview(
      computerUsePanel,
      process.platform === 'linux' ? () => mainWindow : undefined
    ),
    permissionGuide
  )
  const runtimeRoot = environment.WEWORK_HARNESS_RUNTIME_ROOT?.trim()
  if (runtimeRoot) {
    smartApps = new SmartAppManager({
      windows: smartAppWindows,
      dataDirectory: app.getPath('userData'),
      documentsDirectory: () => app.getPath('documents'),
      downloadsDirectory,
      logDirectory: app.getPath('logs'),
      runtimeRoot,
      environment,
      runtimeHost: smartAppRuntimeHost,
    })
  }
  const processExplorerFixture = createProcessExplorerFixture()
  const processExplorerService = createWeworkProcessExplorerService({
    windowLabel: contentsId => dshWindowLabels.get(contentsId) ?? null,
    embeddedBrowserLabel: contentsId => embeddedBrowser?.labelForContentsId(contentsId) ?? null,
    runtime: async () => {
      const diagnostics = desktopRuntime?.diagnostics()
      const pluginSessions = pluginDevelopment ? await pluginDevelopment.list() : []
      return {
        coreDshPid: diagnostics?.coreDshPid ?? null,
        executorPid: diagnostics?.executorPid ?? null,
        workbenchRuntimes: diagnostics?.workbenchRuntimes ?? [],
        pluginDevelopmentPids: pluginSessions.flatMap(session =>
          session.coreDshPid ? [session.coreDshPid] : []
        ),
      }
    },
  })
  await performanceRecorder?.stop()
  performanceRecorder = new PerformanceRecorder({
    logPath: join(app.getPath('logs'), 'performance.log'),
    appVersion: app.getVersion(),
    processSnapshot: () => processExplorerService.snapshot(),
  })
  startStartupMaintenance('performance recording', () =>
    desktopPreferences?.restorePerformanceRecording()
  )
  startStartupMaintenance('window activation diagnostics', async () => {
    const snapshot = await preferences?.read()
    if (snapshot) applyWindowActivationDiagnosticsPreference(snapshot)
  })
  desktopRuntime = new DesktopRuntime({
    isAway: () => systemSleep.awayMode,
    applicationId,
    managedMcpNode:
      (process as NodeJS.Process & { helperExecPath?: string }).helperExecPath || process.execPath,
    requireExecutor: releaseActivationPending,
    workbenchSettings: async (args, verify) => {
      if (
        args.scope === 'workspace_tabs' ||
        args.scope === 'supervisor_control' ||
        args.scope === 'project_management' ||
        args.scope === 'notifications' ||
        args.scope === 'quick_phrase' ||
        args.scope === 'app_market' ||
        args.scope === 'app_lifecycle'
      ) {
        const previous =
          args.scope === 'workspace_tabs' ? await requiredPreferences().readSnapshot() : undefined
        if (previous && !previous.readable) throw new Error('Unreadable workspace tabs')
        const request = previous
          ? {
              ...args,
              tabPreferences: {
                fixedWorkspaceTabs: previous.preferences.fixedWorkspaceTabs,
                startupWorkspaceTabId: previous.preferences.startupWorkspaceTabId,
                defaultWorkspaceTab: previous.preferences.defaultWorkspaceTab,
              },
            }
          : args
        const { settings, schema, edit } = await requestWorkbenchService(request, verify, id =>
          desktopHostEvents.publish('workbench.service', { id, scope: args.scope })
        )
        if (previous && args.patch) {
          if (!edit || typeof edit !== 'object') throw new Error('Invalid tab edit')
          const updated = await requiredPreferences().editWorkspaceTabs(
            previous.preferences,
            edit as Record<string, unknown>,
            verify
          )
          desktopHostEvents.publish('preferences.changed', updated)
        }
        if (args.scope === 'quick_phrase' && args.patch) {
          if (!edit || typeof edit !== 'object' || typeof args.target !== 'string')
            throw new Error('Invalid phrase update')
          const updated = await requiredPreferences().editQuickPhrase(
            args.target,
            edit as Record<string, unknown>,
            verify
          )
          desktopHostEvents.publish('preferences.changed', updated)
        }
        return { settings, schema }
      }
      return workbenchSettings(
        args,
        () => requiredPreferences().readSnapshot(),
        patch =>
          publishPreferences(
            updateDesktopPreferences(patch, undefined, verify),
            enabled => systemSleep.setEnabled(enabled),
            (type, payload) => desktopHostEvents.publish(type, payload)
          ),
        {
          apps: smartApps,
          plugins: desktopRuntime,
          verify,
          notifyKeybindings: () => desktopHostEvents.publish('keybindings.changed', {}),
        }
      )
    },
    confirmPluginInstall: request =>
      confirmCoreDshPluginInstall(request, mainWindow, nativeDialogLanguage),
    modelConfiguration,
    prepareLocalModelProxy: async () => modelProxyResolver(await readModelProxyConfig()),
    environment: { ...environment, WEWORK_APP_VERSION: app.getVersion() },
    dataDirectory: app.getPath('userData'),
    logDirectory: app.getPath('logs'),
    onStartupStep: logStartupStep,
    onDeferredExecutorReady: () => {
      if (isShuttingDown()) return
      notifyRuntimeChanged()
      startStartupMaintenance('component startup confirmation', () =>
        componentUpdates?.confirmStartup()
      )
      startupTelemetrySuccess.markRuntimeReady()
    },
    readWorkbenchMode: async () =>
      normalizeWorkbenchMode((await requiredPreferences().read()).workbenchMode),
    createWorkbenchHostPipe: tabId => {
      const owner = tabId.startsWith('smart-app:')
        ? () => {
            const runtime = desktopRuntime?.workbenchRuntime(tabId)
            const windows = smartAppWindows.owners(tabId.slice('smart-app:'.length))
            if (!runtime || !windows || !embeddedBrowser) return null
            return embeddedBrowser.smartAppCaptureLabel(tabId, runtime.url, windows)
          }
        : tabId
      const pipe = new HostPipeServer(createWorkbenchCapabilityRouter(embeddedBrowser, owner))
      return { hostPipe: pipe, principal: WEWORK_WORKBENCH_PRINCIPAL }
    },
    onExecutorEvent: (event, payload) => {
      systemSleep.handleExecutorEvent(event, payload)
      trayNativeStatus?.handleExecutorEvent(event)
    },
    onExecutorRestarted: () => {
      desktopHostEvents.publish('executor.restarted', {
        pid: desktopRuntime?.diagnostics().executorPid ?? null,
      })
    },
    hostPipe: new HostPipeServer(
      createElectronCapabilityRouter(
        () => mainWindow,
        () => rendererHealth.snapshot(),
        () => smartApps,
        preferences,
        rendererStorage,
        embeddedBrowser,
        computerUse,
        {
          openAiCatalog,
          executorHome:
            environment.WEGENT_EXECUTOR_HOME?.trim() || join(app.getPath('home'), '.wework'),
          processExplorer: processExplorerService,
          appshots: appshots ?? undefined,
          confirmRemoteTemporaryConnection: spec =>
            confirmCoreDshPluginInstall(
              { action: 'temporary', spec },
              mainWindow,
              nativeDialogLanguage
            ),
          approveTemporaryConnection: async (source, scope, account) => {
            await requireTemporaryConnectionAccount(account)
            const cache = join(app.getPath('userData'), 'connection-packages')
            const approved = await approveTemporaryConnectionPackage(source, cache, identity =>
              confirmCoreDshPluginInstall(
                {
                  action: 'temporary',
                  spec: `${identity.name}@${identity.version} SHA-256 ${identity.sha256} (${scope})`,
                },
                mainWindow,
                nativeDialogLanguage
              )
            )
            try {
              await requireTemporaryConnectionAccount(account)
              const newReceipt = await saveTemporaryConnectionApproval(
                cache,
                account,
                scope,
                approved
              )
              return { ...approved, newReceipt }
            } catch (error) {
              await rm(approved.home, { recursive: true, force: true })
              throw error
            }
          },
          temporaryConnectionApproval: async (action, scope, account, digest) => {
            await requireTemporaryConnectionAccount(account)
            const cache = join(app.getPath('userData'), 'connection-packages')
            if (action === 'list') return listTemporaryConnectionApprovals(cache, account, scope)
            if (digest === undefined) throw new Error('Missing temporary connection SHA-256')
            if (action === 'revoke')
              return revokeTemporaryConnectionApproval(cache, account, scope, digest)
            const restored = await restoreTemporaryConnectionPackage(cache, account, scope, digest)
            try {
              await requireTemporaryConnectionAccount(account)
              return restored
            } catch (error) {
              await rm(restored.home, { recursive: true, force: true })
              throw error
            }
          },
          coreDshPlugins: () => desktopRuntime,
          pluginDevelopment: () =>
            pluginDevelopment
              ? {
                  classify: sourceRoot => pluginDevelopment!.classify(sourceRoot),
                  deleteData: () => pluginDevelopment!.deleteData(),
                  focus: () => pluginDevelopment!.focus(),
                  initialize: sourceRoot => pluginDevelopment!.initialize(sourceRoot),
                  list: () => pluginDevelopment!.list(),
                  observe: sourceRoot => pluginDevelopment!.observe(sourceRoot),
                  openDevTools: () => pluginDevelopment!.openDevTools(),
                  openLogDirectory: async () => {
                    const [developmentSession] = await pluginDevelopment!.list()
                    if (!developmentSession) {
                      throw new Error('No Wework plugin development session exists')
                    }
                    const error = await shell.openPath(developmentSession.logDirectory)
                    if (error) throw new Error(error)
                  },
                  restartCoreDsh: () => pluginDevelopment!.restartCoreDsh(),
                  start: sourceRoot => pluginDevelopment!.start(sourceRoot),
                  stop: () => pluginDevelopment!.stop(),
                  validate: sourceRoot => pluginDevelopment!.validate(sourceRoot),
                }
              : null,
          appUpdates,
          browserAnnotations,
          cleanupStaleTemporaryImages: cleanTemporaryImages,
          events: desktopHostEvents,
          feedback,
          applicationMenu: () => applicationMenu,
          updateApplicationMenuCapabilities: (label, capabilities) => {
            menuCapabilities.set(label, capabilities)
            const window = applicationMenuWindow()
            if (window && menuLabelForWindow(window) === label) syncApplicationMenuCapabilities()
          },
          updateApplicationMenuLanguage: language => {
            nativeDialogLanguage = language
            applicationMenu?.setLanguage(language)
          },
          quitApplication: () => requestApplicationShutdown(() => app.quit()),
          relaunchApplication: () => {
            app.relaunch()
            requestApplicationShutdown(() => app.quit())
          },
          openRuntimeTask: taskAddressId =>
            dispatchTrayAction({
              type: 'open-task',
              source: 'notification',
              taskId: taskAddressId,
            }),
          registerMcpAppCleanup: cleanup => {
            mcpAppCleanups.add(cleanup)
          },
          requestMcpApp: payload => {
            mcpAppRuntime ??= new McpAppRuntime(
              request => {
                if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
                return desktopRuntime.requestExecutor('runtime.mcp_apps.request', request)
              },
              async (apiBaseUrl, expectedUserId) => {
                const credential = await requiredCloudCredentials().refreshAccessToken(
                  apiBaseUrl,
                  expectedUserId
                )
                return credential.accessToken
              },
              () => readCloudConnection(rendererStorage!)
            )
            return mcpAppRuntime.request(payload)
          },
          executorPid: () => desktopRuntime?.diagnostics().executorPid ?? null,
          modelConfiguration,
          requestModelRuntime: input => modelRuntimeRequest.request(input),
          submitTaskInput: requestLocalRuntime,
          syncLocalModels: () => desktopRuntime!.syncLocalModels(),
          secureStorage,
          takePendingWorkspaceOpenRequests,
          pendingSchemes,
          openScheme: openSchemeInMainWindow,
          updatePreferences: updateDesktopPreferences,
          weworkSyncAccountScope: weworkSync.accountScope,
          weworkSyncCreatePersonalTask: createPersonalTask,
          weworkSyncRespondToPersonalApproval: approvalParams =>
            weworkSync.withVerifiedAccount(accountScope => {
              if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
              return desktopRuntime.respondToScopedPersonalApproval(accountScope, approvalParams)
            }),
          weworkSyncSendPersonalMessage: sendPersonalMessage,
          weworkSyncReadPortableFeed: (accountScope, query) =>
            weworkSync.readForAccount(accountScope, () => {
              if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
              return desktopRuntime.readScopedPortableFeed(accountScope, query)
            }),
          weworkSyncRequest: weworkSync.request,
        },
        {
          disconnectMcpAppSession: sessionId => mcpAppRuntime?.dispose(sessionId),
          captureTarget: windowLabel => labeledWindow(windowLabel)?.webContents ?? null,
          labeledWindow,
          cancelCloseToTray: cancelMainWindowClose,
          closeToTray: closeMainWindowToTray,
          focusMainWindow: reactivateMainWindow,
          focusWindow: windowLabel => {
            const target =
              windowLabel === 'main'
                ? mainWindow
                : windowLabel === 'popout-window'
                  ? popoutWindow
                  : (workspaceWindows.get(windowLabel) ?? null)
            if (target) presentWindow(target, { source: 'desktop-control', windowLabel })
          },
          hideMainWindow: hideMainWindowToBackground,
          openProcessExplorer: () => openProcessExplorerWindow(),
          setProcessExplorerAlwaysOnTop: alwaysOnTop => {
            const target = processExplorerWindow
            if (!target || target.isDestroyed()) return { alwaysOnTop: false }
            target.setAlwaysOnTop(alwaysOnTop)
            return { alwaysOnTop: target.isAlwaysOnTop() }
          },
          computerUsePanelWindow: kind =>
            kind === 'guide'
              ? permissionGuide.verificationWindow()
              : computerUsePanel.verificationWindow(),
          processExplorerWindowSnapshot: () =>
            captureProcessExplorerWindowSnapshot(processExplorerWindow, process.pid),
          setProcessExplorerWindowSize: (width, height) => {
            const target = processExplorerWindow
            if (!target || target.isDestroyed()) return
            target.setSize(Math.max(520, Math.round(width)), Math.max(360, Math.round(height)))
          },
          closeProcessExplorerWindow: () => {
            const target = processExplorerWindow
            if (target && !target.isDestroyed()) target.close()
          },
          setProcessExplorerWindowHidden: hidden => {
            const target = processExplorerWindow
            if (!target || target.isDestroyed()) return
            if (hidden) target.hide()
            else {
              target.show()
              target.focus()
            }
          },
          spawnProcessExplorerFixture: () => processExplorerFixture.spawn(),
          stopProcessExplorerFixture: () => processExplorerFixture.stop(),
          dockVisible: () => dockVisible,
          rendererStartupReady,
          rendererStartupFailed: failure => {
            if (startupSplash?.snapshot().state === 'closed') {
              console.error('[renderer] failure after startup', failure)
              return
            }
            recordStartupFailure(failure, failure.source)
            logStartupStep('renderer-startup', 'failed')
            startupTelemetry.fail('renderer_initialize')
            return startupSplash?.showError()
          },
          startupSplashSnapshot: () => startupSplash?.snapshot() ?? null,
          startupSplashInspect: () => startupSplashObserver?.inspect() ?? startupSplashInspection(),
          startupSplashClick: testId => clickStartupSplash(startupSplashWindow, testId),
          startupSplashSize: (width, height) => {
            const target = startupSplashWindow
            if (!target || target.isDestroyed()) {
              throw new Error('Startup splash is unavailable for resizing')
            }
            return setE2EWindowSize(target, width, height)
          },
          startupLogPath: path => app.setPath('logs', path ?? applicationLogDirectory),
          closeStartupSplash: () => {
            const target = startupSplashWindow
            if (!target || target.isDestroyed()) return false
            target.close()
            return true
          },
          trayActivate: activation => trayManager?.activate(activation) ?? false,
          traySetState: state => {
            const previous = pendingTrayState
            pendingTrayState = state
            trayManager?.setState(state)
            syncDockBadge(app.dock, state.unreadCount, developmentDockIdentity?.badge)
            // Refresh quotas for task transitions, independently of menu and badge updates.
            if (state.runningRevision > 0 && previous?.runningRevision !== state.runningRevision) {
              void trayNativeStatus?.refresh()
            }
          },
          traySnapshot: () => {
            const snapshot = trayManager?.snapshot()
            return snapshot ? { ...snapshot, dockBadge: app.dock?.getBadge() ?? null } : null
          },
          openWorkspace: openWorkspaceWindow,
          showMain: reactivateMainWindow,
          closeWorkspace: label => {
            const target = workspaceWindows.get(label)
            if (!target || target.isDestroyed()) throw new Error('Workspace window is unavailable')
            target.close()
          },
          openPopoutTaskInMain: taskAddressId => {
            popoutWindow?.hide()
            dispatchTrayAction({ type: 'open-task', source: 'popout', taskId: taskAddressId })
          },
          popoutWindowSnapshot: () => ({
            bounds: popoutWindow && !popoutWindow.isDestroyed() ? popoutWindow.getBounds() : null,
            exists: Boolean(popoutWindow && !popoutWindow.isDestroyed()),
            focused: Boolean(
              popoutWindow && !popoutWindow.isDestroyed() && popoutWindow.isFocused()
            ),
            visible: Boolean(
              popoutWindow && !popoutWindow.isDestroyed() && popoutWindow.isVisible()
            ),
            windowId: popoutWindow && !popoutWindow.isDestroyed() ? popoutWindow.id : null,
            webContentsId:
              popoutWindow && !popoutWindow.isDestroyed() ? popoutWindow.webContents.id : null,
          }),
          capturePopout: async () => {
            const target = await ensureAuxiliaryWindow('popout-window')
            await popoutWindowReadyPromise
            return captureWebContentsDataUrl(target.webContents)
          },
          completeSystemDragDrop: async (payload, presentationId) => {
            // Direct native actions bind the current presentation synchronously at host entry.
            const owner = presentationId ?? systemDragPresentationId
            if (owner !== systemDragPresentationId) return false
            pendingSystemDrops.push(payload)
            desktopHostEvents.publish('systemDrag.pending', {})
            await showPopoutWindow()
            return owner === systemDragPresentationId
          },
          dismissPopout: () => popoutWindow?.hide(),
          dismissSystemDragPanel: (presentationId, inputAt) => {
            if (systemDragPresentationId === null) return false
            const ownsPresentation =
              presentationId !== null
                ? presentationId === systemDragPresentationId
                : inputAt !== undefined && inputAt >= systemDragPresentedAt
            if (!ownsPresentation) return false
            // Native dragend may hide before the matching drop request reaches the host.
            // Keep its identity valid for that drop, while cancelling any pending show.
            systemDragPresentationRequested = false
            systemDragWindow?.hide()
            publishSystemDragContext()
            return true
          },
          getSystemDragContext: currentSystemDragContext,
          runtimeDiagnostics: () => ({
            systemSleepBlocked: systemSleep.blocked,
            ...(desktopRuntime?.diagnostics() ?? {
              coreDshPid: null,
              developmentPlugin: null,
              executorPid: null,
              workbenchRuntimes: [],
            }),
            release: {
              id: process.env.WEWORK_ACTIVE_RELEASE_ID ?? null,
              hostExecutable: process.execPath,
              runtimeRoot: startupRuntimeEnvironment?.WEWORK_HARNESS_RUNTIME_ROOT,
              coreDshPath: startupRuntimeEnvironment?.WEWORK_HARNESS_RESOURCE_ROOT,
              corePluginsPath: startupRuntimeEnvironment?.WEWORK_CORE_PLUGIN_ROOT,
              executorPath: startupRuntimeEnvironment?.WEWORK_EXECUTOR_PATH,
              codexPath: startupRuntimeEnvironment?.CODEX_BINARY_PATH,
              dwsPath: startupRuntimeEnvironment?.DWS_BINARY_PATH,
            },
          }),
          scheduleCoreDshRestart,
          setSystemDragContext: context => {
            systemDragContext = context
            publishSystemDragContext()
          },
          setPopoutMode: mode => {
            const previousMode = popoutWindowMode
            popoutWindowMode = mode
            resizePopoutWindow(previousMode, mode)
          },
          setSystemSleepEnabled: enabled => systemSleep.setEnabled(enabled),
          getAwayMode: () => systemSleep.awayMode,
          setAwayMode: async enabled => {
            const away = await systemSleep.setAwayMode(enabled, async value => {
              if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
              await desktopRuntime.setAwayMode(value)
            })
            desktopHostEvents.publish('awayMode.changed', { enabled: away })
            return away
          },
          setSystemSleepTaskActive: (source, active) => systemSleep.setTaskActive(source, active),
          showPopout: showPopoutWindow,
          showSystemDragPanel,
          systemDragPanelVisible: () =>
            Boolean(
              systemDragWindow && !systemDragWindow.isDestroyed() && systemDragWindow.isVisible()
            ),
          takePendingSystemDrops: windowLabel => {
            const drops = pendingSystemDrops
            if (windowLabel === 'popout-window') {
              pendingSystemDrops = []
              return drops
            }
            // The Popout Window is opened by the host to receive new-chat drops.
            pendingSystemDrops = drops.filter(drop => drop.action === 'new-chat')
            return drops.filter(drop => drop.action !== 'new-chat')
          },
          workspaceWindowSnapshots: () =>
            [...workspaceWindows.entries()].flatMap(([label, target]) =>
              target.isDestroyed()
                ? []
                : [
                    {
                      label,
                      focused: target.isFocused(),
                      visible: target.isVisible(),
                    },
                  ]
            ),
        }
      )
    ),
  })
  trayNativeStatus = new TrayNativeStatusController({
    preferences,
    codexSubscriptionActiveAtStartup: codexSubscriptionEnabled,
    requestExecutor: (method, params) => {
      if (!desktopRuntime) return Promise.reject(new Error('Desktop runtime is unavailable'))
      return desktopRuntime.requestExecutor(method, params)
    },
    apply: status => trayManager?.setNativeStatus(status),
  })
  logStartupStep('runtime-configure', 'completed')
}

function currentElectronLaunch(): { command: string; args: string[] } {
  const inheritedArguments = pluginDevelopmentElectronArguments(name =>
    app.commandLine.hasSwitch(name)
  )
  return packagedApplication
    ? { command: process.execPath, args: inheritedArguments }
    : { command: process.execPath, args: [packageRoot, ...inheritedArguments] }
}

function scheduleComputerUseStartup(): void {
  if (computerUseStartupScheduled || isShuttingDown()) return
  const service = computerUse
  const store = preferences
  if (!service || !store) return
  computerUseStartupScheduled = true
  setImmediate(() => {
    void restoreComputerUseAfterStartup({
      isShuttingDown: () => isShuttingDown() || computerUse !== service,
      readPreferences: () => store.read(),
      setEnabled: enabled => service.restoreEnabled(enabled),
    }).catch(error => {
      console.error('[computer-use] lazy startup failed', error)
    })
  })
}

function notifyRuntimeChanged(): void {
  mainWindow?.webContents.send('runtime:changed')
}

function startDesktopRuntime(): Promise<void> {
  if (runtimeStartPromise) return runtimeStartPromise
  logStartupStep('desktop-runtime-start', 'started')
  runtimePhase = 'initializing'
  runtimeError = null
  lastStartupFailure = null
  startupDataFailure = null
  startStartupMaintenance('development status', () =>
    pluginDevelopmentChildRuntime?.writeState('starting')
  )
  notifyRuntimeChanged()
  runtimeStartPromise = (async () => {
    if (packagedApplication && !process.env.WEWORK_ACTIVE_RELEASE_ID) {
      windowsInstallation = await pendingWindowsInstallation(
        releaseStore,
        process.execPath,
        app.getVersion()
      )
      if (windowsInstallation) {
        const dataDirectory = app.getPath('userData')
        const proceed = await settleReleaseBeforeStartup(
          releaseStore,
          dataDirectory,
          confirmStartupDataRestore,
          true,
          executorHome
        )
        if (!proceed) {
          throw new Error(
            app.getLocale().startsWith('zh')
              ? '更新数据等待恢复确认，原始数据已保留。'
              : 'Update recovery needs confirmation. Original data is preserved.'
          )
        }
        await prepareWindowsInstallationProfile(
          releaseStore,
          dataDirectory,
          windowsInstallationId(app.getVersion(), windowsInstallation)
        )
      }
    }
    await configureDesktopRuntime()
    logStartupStep('core-dsh-start', 'started')
    startupProgress.report('core-dsh')
    await desktopRuntime?.start()
    logStartupStep('core-dsh-start', 'completed')
    if (packagedApplication && process.platform === 'win32')
      startStartupMaintenance('installed release registration', async () => {
        const installed = await appUpdates.reconcileInstalledRelease(
          (await runningDesktopComponents()).paths
        )
        if (installed) process.env.WEWORK_ACTIVE_RELEASE_ID = installed.id
      })
    startStartupMaintenance('tray status', () => trayNativeStatus?.start())
    await loadPrimaryDshView()
    startStartupMaintenance('workspace window restoration', restoreFixedWorkspaceWindows)
    if (!desktopRuntime?.state().executorUnavailable) {
      startStartupMaintenance('component startup confirmation', () =>
        componentUpdates?.confirmStartup()
      )
    }
    runtimePhase = lastStartupFailure ? 'failed' : 'ready'
    if (lastStartupFailure) return
    startStartupMaintenance('development watcher', () =>
      pluginDevelopmentChildRuntime?.startWatcher()
    )
    startStartupMaintenance('development status', () =>
      pluginDevelopmentChildRuntime?.writeState('ready')
    )
    logStartupStep('desktop-runtime-start', 'completed')
    if (!releaseActivationPending || !desktopRuntime?.state().executorUnavailable) {
      startupTelemetrySuccess.markRuntimeReady()
    }
  })()
    .catch(async error => {
      const failurePublished = startupTelemetry.fail('desktop_runtime')
      startupDataFailure = error instanceof LocalJsonReadError ? error : null
      try {
        if (!startupDataFailure && (await componentUpdates?.rollbackStartup())) {
          console.error(
            '[components] startup failed after activation; rolling back and relaunching'
          )
          if (failurePublished) {
            const failureSequence = desktopHostEvents.latestSequence()
            await Promise.race([
              desktopHostEvents.waitUntilRead(failureSequence),
              new Promise<void>(resolve => setTimeout(resolve, 1_500)),
            ])
          }
          app.relaunch()
          app.exit(1)
          return
        }
      } catch (rollbackError) {
        console.error('[components] rollback compatibility check failed; refusing relaunch')
        error = rollbackError
      }
      recordStartupFailure(error, 'desktop_runtime')
      startStartupMaintenance('development error status', () =>
        pluginDevelopmentChildRuntime?.writeState(
          'error',
          error instanceof Error ? error : new Error(String(error))
        )
      )
      logStartupStep('desktop-runtime-start', 'failed', {
        errorType: error instanceof Error ? error.name : typeof error,
      })
      console.error('[runtime] startup failed', error)
      // Startup failed before the runtime could apply persisted diagnostics
      // preferences; apply them here so the persisted toggle still takes
      // effect for this session. Read failures stay isolated from recovery.
      startStartupMaintenance('window activation diagnostics', async () => {
        const snapshot = await preferences?.read()
        if (snapshot) applyWindowActivationDiagnosticsPreference(snapshot)
      })
      const activeReleaseId = process.env.WEWORK_ACTIVE_RELEASE_ID
      if (startupDataFailure && process.platform === 'win32' && activeReleaseId) {
        await releaseStore
          .activation()
          .then(async activation => {
            if (activation?.to !== activeReleaseId) return
            await atomicReleaseWrite(join(releaseStore.root, 'recovery-required'), activation.token)
            recoveryTrial = activation.token
          })
          .catch(error => console.error('[release] failed to hold startup for recovery', error))
      }
      const canRepairData = rendererStorage?.canRepairStartup(startupDataFailure) ?? false
      void startupSplash
        ?.showError(null, startupDataFailure?.path, canRepairData)
        .catch(async splashError => {
          console.error('[startup-splash] failed to show runtime failure', splashError)
          if (recoveryTrial) {
            recoveryTrial = null
            await rm(join(releaseStore.root, 'recovery-required'), { force: true }).catch(error =>
              console.error('[release] failed to release the startup recovery hold', error)
            )
          }
          if (!keepE2EWindowInBackground) mainWindow?.show()
          await startupSplash?.close()
        })
    })
    .finally(() => {
      runtimeStartPromise = null
      notifyRuntimeChanged()
    })
  return runtimeStartPromise
}

if (hasSingleInstanceLock) {
  app
    .whenReady()
    .then(async () => {
      logStartupStep('electron-ready', 'completed')
      if (process.platform === 'darwin' && app.dock && developmentDockIdentity) {
        syncDockBadge(app.dock, 0, developmentDockIdentity.badge)
        console.info('[development] Dock identity configured', developmentDockIdentity)
      }
      cleanTemporaryImages = await startE2EFilesystemTrace()
      logStartupStep('log-retention-start', 'started')
      startStartupMaintenance('log retention', () => logRetention.start())
      if (keepE2EWindowInBackground) {
        app.hide()
        app.dock?.hide()
        dockVisible = false
      }
      const devCloud = developmentCloudDirectory(
        process.env,
        packagedApplication,
        app.getPath('appData'),
        app.getPath('userData')
      )
      preferences = devCloud
        ? new DevelopmentPreferencesStore(app.getPath('userData'), devCloud)
        : new PreferencesStore(app.getPath('userData'))
      if (realModelProfile) {
        const saved = new PreferencesStore(realModelProfile)
        const { cloudConnection, localCodexSubscriptionEnabled } = await saved.read()
        await saved.close()
        const profile = cloudConnection as Record<string, unknown> | undefined
        await preferences.update({
          ...(profile?.credentialMode === 'desktop_refresh'
            ? { cloudConnection: { ...profile, token: undefined, tokenExpiresAt: undefined } }
            : {}),
          ...(typeof localCodexSubscriptionEnabled === 'boolean'
            ? { localCodexSubscriptionEnabled }
            : {}),
        })
      }
      const preferenceStore = preferences
      mainWindowState = new MainWindowStateController(preferences, error =>
        console.error('[window-state] Failed to save main window geometry', error)
      )
      appshots = new AppshotsService({
        captureRoot: join(executorHome, 'workspace', 'attachments', 'draft', 'appshots'),
        events: desktopHostEvents,
        showMain: reactivateMainWindow,
        playSound: async () => {
          const preferences = await requiredPreferences().read()
          if (preferences.appshotsPlaySound !== false) shell.beep()
        },
      })
      desktopPreferences = new DesktopPreferencesController(preferences, {
        isShuttingDown,
        configurePopoutShortcut: shortcut => popoutShortcut?.configure(shortcut),
        configureAppshotsShortcut: shortcut => {
          if (!appshots) throw new Error('Appshots are unavailable')
          appshots.configure(shortcut)
        },
        setPerformanceRecordingEnabled: async enabled => {
          if (isShuttingDown() && enabled) throw new Error('The application is shutting down')
          if (!performanceRecorder) throw new Error('Performance recorder is unavailable')
          await performanceRecorder.setEnabled(enabled)
        },
      })
      rendererStorage = createDesktopRendererStorage(app.getPath('userData'), {
        enabled: pythonRuntimeEnabled,
        isShuttingDown,
        python: () => pythonRuntimeManagerPromise,
        development: () => pluginDevelopment,
        invalidatePortableAccount,
      })
      logStartupStep('desktop-stores-create', 'completed')
      if (!pluginDevelopmentInstance) {
        popoutShortcut = new GlobalShortcutController(globalShortcut, togglePopoutWindow, error =>
          console.error('[popout-window] global shortcut failed', error)
        )
      }
      cloudCredentials = new CloudCredentialService(
        realModelProfile || devCloud || app.getPath('userData'),
        undefined,
        undefined,
        Boolean(realModelProfile),
        confirmDeviceIdentityRepair
      )
      startupRecovery = new StartupRecoveryService({
        rendererStorage,
        preferences,
        cloudCredentials,
        prepareCleanup: async () => {
          await runtimeStartPromise
          await prepareApplicationShutdown(true)
          disposeCoreDshViews()
          if (mainWindow && !mainWindow.isDestroyed()) {
            await mainWindow.webContents.loadURL('about:blank')
          }
        },
        clearRuntimeFiles: () => clearStartupRuntimeFiles(app.getPath('userData')),
        clearOpenAiCatalog: () => openAiCatalog.clear(),
        clearUserFiles: () => {
          const environment = startupRuntimeEnvironment ?? process.env
          const home = environment.WEGENT_EXECUTOR_HOME?.trim() || executorHome
          return clearStartupUserFiles({
            dataDirectory: app.getPath('userData'),
            codexHome: environment.WEGENT_CODEX_HOME?.trim() || join(home, 'codex'),
            claudeHome: environment.WEGENT_CLAUDE_HOME?.trim() || join(home, 'claude'),
            capabilitiesHome:
              environment.WEGENT_CAPABILITIES_HOME?.trim() || join(home, 'capabilities'),
            protectedAgentHomes: [
              join(app.getPath('home'), '.codex'),
              join(app.getPath('home'), '.claude'),
            ],
          })
        },
        clearCache: () => session.defaultSession.clearCache(),
        clearAppStorage: () =>
          session.defaultSession.clearStorageData({
            storages: ['serviceworkers', 'cachestorage'],
          }),
        clearUserStorage: () =>
          session.defaultSession.clearStorageData({
            storages: ['cookies', 'localstorage', 'indexdb'],
          }),
        disablePlugin: async name => {
          if (!desktopRuntime) throw new Error('Desktop runtime is unavailable')
          await desktopRuntime.setCoreDshPluginEnabled(name, false)
        },
        log: logStartupStep,
        relaunch: async () => {
          if (recoveryTrial)
            await atomicReleaseWrite(join(releaseStore.root, 'retry-after-repair'), recoveryTrial)
          else app.relaunch()
        },
        shutdown: () => requestApplicationShutdown(() => app.exit(0)),
      })
      logStartupStep('startup-recovery-install', 'completed')
      installDshWindowLabelHeaders()
      installIpc()
      logStartupStep('desktop-ipc-install', 'completed')
      windowClosePolicy = new WindowClosePolicy({
        read: async () => {
          const current = await preferences?.read()
          return {
            closeToTrayEnabled:
              typeof current?.closeToTrayEnabled === 'boolean' ? current.closeToTrayEnabled : true,
            closeToTrayHintSeen:
              typeof current?.closeToTrayHintSeen === 'boolean'
                ? current.closeToTrayHintSeen
                : false,
          }
        },
        markCloseToTrayHintSeen: async () => {
          await preferences?.update({ closeToTrayHintSeen: true })
        },
      })
      try {
        installApplicationMenu()
      } catch (error) {
        console.warn('[menu] failed to install application menu', error)
      }
      await createWindow(
        resolveStartupSplashTheme(undefined, nativeTheme.shouldUseDarkColors),
        undefined
      )
      const initialSplash = startupSplashWindow
      const initialBounds = initialSplash?.getBounds()
      startStartupMaintenance('desktop preferences', async () => {
        const settings = await preferenceStore.read()
        if (isShuttingDown()) return
        desktopAppearance.update(settings)
        void desktopDownloadPolicy.update(settings)
        nativeTheme.on('updated', () => desktopAppearance.update())
        logStartupStep('startup-preferences-read', 'completed')
        const saved = settings.mainWindowState
        if (saved && initialSplash && initialBounds && !initialSplash.isDestroyed()) {
          const current = initialSplash.getBounds()
          if (
            current.x === initialBounds.x &&
            current.y === initialBounds.y &&
            current.width === initialBounds.width &&
            current.height === initialBounds.height &&
            !initialSplash.isMaximized()
          ) {
            const display = screen.getDisplayMatching(current)
            const layout = startupWindowLayout(
              display.workArea,
              saved,
              screen.getAllDisplays().map(display => display.workArea)
            )
            initialSplash.setBounds(layout.bounds)
            if (layout.maximized) initialSplash.maximize()
          }
        }
        startStartupMaintenance('Appshots shortcut', () =>
          appshots?.configure(resolveAppshotsShortcut(settings))
        )
        startStartupMaintenance('popout shortcut', () =>
          popoutShortcut?.configure(resolvePopoutShortcut(settings))
        )
      })
      startStartupMaintenance('system resume', () => systemResume.start())
      if (!pluginDevelopmentInstance) {
        startStartupMaintenance('tray', () => {
          const manager = createTrayManager()
          manager.create()
          trayManager = manager
          if (pendingTrayState) manager.setState(pendingTrayState)
        })
      }
      void startDesktopRuntime()
    })
    .catch(error => {
      console.error('[startup] failed to initialize desktop host', error)
      void showStartupRecovery(error)
        .then(() => {
          mainWindow?.hide()
          startupSplashWindow?.hide()
        })
        .catch(recoveryError => console.error('[startup] recovery window failed', recoveryError))
    })
}

function reportLogCleanup(result: LogCleanupResult): void {
  if (result.removedFiles > 0) {
    console.info('[logs] retention cleanup completed', {
      remainingBytes: result.remainingBytes,
      removedBytes: result.removedBytes,
      removedFiles: result.removedFiles,
      scannedFiles: result.scannedFiles,
    })
  }
  if (result.failures.length > 0) {
    console.warn('[logs] retention cleanup had failures', {
      failureCount: result.failures.length,
    })
  }
}

function desktopComponentResourcesRoot(): string {
  const resourcesRoot = packagedApplication
    ? (installedMacosReleaseResources() ?? process.resourcesPath)
    : developmentResourcesRoot
  const configuredComponentResourcesRoot = process.env.WEWORK_COMPONENT_RESOURCES_ROOT?.trim()
  return !packagedApplication && configuredComponentResourcesRoot
    ? resolve(configuredComponentResourcesRoot)
    : resourcesRoot
}

function runningDesktopComponents(): Promise<PreparedDesktopComponents> {
  desktopComponentsPromise ??= prepareDesktopComponents({
    isPackaged: packagedApplication,
    managerOptions: {
      bundledComponentDirectory: bundledComponentDirectory(process.env, app.getPath('userData')),
      deferBundledExecutorValidation: true,
      bundledPluginsCache: bundledPluginsCacheDirectory(app.getPath('userData')),
      allowUnavailableCodex: true,
      validateExecutor: path =>
        assertExecutorWorkbenchCompatibility({ ...process.env, WEWORK_EXECUTOR_PATH: path }),
      log: event => appUpdateLogger.info(event),
      reportPreparation: (step, status, details) =>
        logStartupStep(`desktop-components-${step}`, status, details),
      resourcesRoot: desktopComponentResourcesRoot(),
      dataDirectory: process.env.WEWORK_COMPONENT_DATA_DIRECTORY?.trim() || app.getPath('userData'),
      updateBaseUrl,
      currentAppVersion: app.getVersion(),
    },
  }).catch(error => {
    desktopComponentsPromise = null
    throw error
  })
  return desktopComponentsPromise
}

async function desktopEnvironment(): Promise<NodeJS.ProcessEnv> {
  const componentResourcesRoot = desktopComponentResourcesRoot()
  startupProgress.report('components')
  logStartupStep('desktop-components-prepare', 'started')
  const preparedComponents = await runningDesktopComponents()
  logStartupStep('desktop-components-prepare', 'completed')
  componentUpdates = preparedComponents.manager
  const components = preparedComponents.paths
  const developmentRuntimeRoot = resolve(
    packageRoot,
    '..',
    'node_modules',
    '.cache',
    'harness-runtime-dev'
  )
  const configuredRuntimeRoot = process.env.WEWORK_HARNESS_RUNTIME_ROOT?.trim()
  logStartupStep('core-runtime-materialize', 'started')
  if (!configuredRuntimeRoot && components) startupProgress.report('runtime-files')
  const runtimeRoot = configuredRuntimeRoot
    ? configuredRuntimeRoot
    : components
      ? await materializeBundledRuntimes(
          components.coreDsh,
          packagedHarnessRuntimePaths().cache,
          ['core'],
          {
            onProgress: ({ stage, phase, elapsedMs, role, archiveBytes }) =>
              logStartupStep(`core-runtime-${stage}`, phase, {
                phaseElapsedMs: elapsedMs,
                role,
                archiveBytes,
              }),
          }
        )
      : developmentRuntimeRoot
  logStartupStep('core-runtime-materialize', 'completed')
  logStartupStep('node-runtime-prepare', 'started')
  const nodeRuntime = await electronNodeRuntime()
  logStartupStep('node-runtime-prepare', 'completed')
  const pythonRuntime = await managedPythonRuntime()
  console.info('[python-runtime]', {
    event: 'python-runtime-bootstrap-configured',
    enabled: pythonRuntimeEnabled,
    platform: process.platform,
    arch: process.arch,
  })
  const cliBin = join(app.getPath('userData'), 'runtime', 'wework-cli-bin')
  const nodeCommand =
    nodeRuntime.status.source === 'electron' && process.platform === 'darwin'
      ? [join(nodeRuntime.environment.WEWORK_RUNTIME_BIN!, 'node')]
      : [nodeRuntime.status.path]
  startupProgress.report('cli')
  logStartupStep('wework-cli-install', 'started')
  startStartupMaintenance('Wework CLI installation', async () => {
    await installWeworkCli(
      cliBin,
      resolve(packageRoot, 'dist', 'cli', 'wework-cli.mjs'),
      process.platform,
      {
        appCommand: weworkCliAppCommand(),
        nodeCommand,
      }
    )
    if (
      shouldInstallUserWeworkCli(process.platform, {
        environment: process.env,
        packagedApplication,
        pluginDevelopmentInstance,
      })
    ) {
      const userCliBin = join(app.getPath('home'), '.local', 'bin')
      const userCliPath = join(userCliBin, 'wework')
      if (await canReplaceWeworkCli(userCliPath)) {
        await installWeworkCli(
          userCliBin,
          resolve(packageRoot, 'dist', 'cli', 'wework-cli.mjs'),
          process.platform,
          {
            appCommand: weworkCliAppCommand(),
            nodeCommand,
          }
        )
      } else {
        console.warn(`Wework CLI install path is not managed by Wework: ${userCliPath}`)
      }
    }
    logStartupStep('wework-cli-install', 'completed')
  })
  // Expose bundled sidecars such as `dws` to agent shells. Without this entry
  // skills fall back to scanning the home directory, which triggers macOS
  // privacy prompts (for example, Photos).
  const componentBin = components?.dws
    ? dirname(components.dws)
    : join(componentResourcesRoot, 'bin')
  nodeRuntime.environment.PATH = [cliBin, componentBin, nodeRuntime.environment.PATH?.trim()]
    .filter(Boolean)
    .join(delimiter)
  const runtimeEnvironment = pythonRuntimeEnabled
    ? pythonRuntime.environment()
    : { ...nodeRuntime.environment }
  if (pythonRuntimeEnabled)
    runtimeEnvironment.PATH = [cliBin, runtimeEnvironment.PATH?.trim()]
      .filter(Boolean)
      .join(delimiter)
  startupProgress.report('workspace')
  logStartupStep('workbench-environment', 'started')
  modelDiagnosticsServer ??= new ModelDiagnosticsServer(requiredPreferences())
  const diagnosticsEnvironment = await modelDiagnosticsServer.start().catch(() => {
    console.warn('[telemetry] Local model diagnostics are unavailable')
    return {}
  })
  const environment = prepareWorkbenchEnvironment({
    environment: {
      ...runtimeEnvironment,
      ...diagnosticsEnvironment,
      WEWORK_DESKTOP_DATA_SCHEMA: String(packageMetadata.weworkDataSchema ?? 2),
      WEWORK_HARNESS_RUNTIME_ROOT: runtimeRoot,
      WEWORK_HARNESS_RESOURCE_ROOT:
        components?.coreDsh ?? join(componentResourcesRoot, 'harness-runtime'),
      ...(components
        ? {
            WEWORK_CORE_PLUGIN_ROOT: components.weworkCorePlugins,
            WEWORK_CORE_PLUGINS_SHA256: components.contentSha256.weworkCorePlugins,
          }
        : {}),
      WEGENT_BUNDLED_PLUGIN_MARKETPLACE_DIR: join(
        components?.bundledPlugins ?? join(componentResourcesRoot, 'bundled-plugins'),
        'wework-personal'
      ),
      ...(process.env.WEWORK_EXECUTOR_PATH?.trim() || !components
        ? {}
        : existsSync(components.executor)
          ? { WEWORK_EXECUTOR_PATH: components.executor }
          : {}),
      ...(process.env.CODEX_BINARY_PATH?.trim() ||
      !components?.codex ||
      !existsSync(components.codex)
        ? {}
        : { CODEX_BINARY_PATH: components.codex, CODEX_BIN: components.codex }),
      ...(components && existsSync(components.dws)
        ? {
            ...(process.env.DWS_BINARY_PATH?.trim() ? {} : { DWS_BINARY_PATH: components.dws }),
            WEWORK_COMPONENT_DWS_PATH: components.dws,
            WEWORK_COMPONENT_DWS_SOURCE: components.dwsSource,
          }
        : {}),
    },
    metadata: packageMetadata,
    homeDirectory: app.getPath('home'),
  })
  logStartupStep('workbench-environment', 'completed')
  if (environment.WEWORK_DEVELOPMENT_ISOLATED === '1') {
    await assertExecutorWorkbenchCompatibility(environment)
    logStartupStep('development-history', 'started')
    await prepareDevelopmentHistory(
      environment,
      app.getPath('userData'),
      process.env.HOME?.trim() || app.getPath('home')
    )
    logStartupStep('development-history', 'completed')
  }
  return environment
}

function weworkCliAppCommand(): string[] {
  return packagedApplication ? [process.execPath] : [process.execPath, packageRoot]
}

function desktopControlRegistryDirectory(): string {
  return (
    process.env.WEWORK_DESKTOP_CONTROL_REGISTRY_DIR?.trim() ||
    join(
      resolveWorkbenchPaths({
        environment: process.env,
        metadata: packageMetadata,
        homeDirectory: app.getPath('home'),
      }).shared,
      'desktop-instances'
    )
  )
}

function desktopControlInstanceId(): string {
  const developmentId = process.env.WEWORK_DEV_INSTANCE_LABEL?.trim()
  if (pluginDevelopmentInstance && developmentId) {
    return `plugin-development-${developmentId}`
  }
  const identity = createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 12)
  return `main-${identity}`
}

function electronNodeRuntime(): Promise<ElectronNodeRuntime> {
  electronNodeRuntimePromise ??= (async () => {
    const nodePath = await configuredNodePath()
    const runtime = await prepareElectronNodeRuntime({
      dataDirectory: app.getPath('userData'),
      environment: {
        ...process.env,
        ...(nodePath ? { WEWORK_NODE_PATH: nodePath } : {}),
      },
      helperExecPath: (process as NodeJS.Process & { helperExecPath: string }).helperExecPath,
      nodeVersion: nodePath ? '' : process.versions.node,
      platform: process.platform,
    })
    if (nodePath) {
      startStartupMaintenance('Node version discovery', async () => {
        runtime.status.version = await readNodeVersion(nodePath)
      })
    }
    return runtime
  })()
  return electronNodeRuntimePromise
}

async function pythonRuntimeDownloads() {
  if (process.env.WEWORK_PARENT_PYTHON_DOWNLOADS_URL) {
    return fetchParentPythonRuntimeDownloads(process.env, cloudFetch)
  }
  return fetchPythonRuntimeDownloads({
    connection: () => {
      if (!rendererStorage) throw new PythonRuntimeLoginRequiredError()
      return readCloudConnection(rendererStorage)
    },
    accessToken: async (api, connection) => {
      if (
        connection.credentialMode !== 'desktop_refresh' &&
        typeof connection.token === 'string' &&
        connection.token
      )
        return connection.token
      try {
        return (
          await requiredCloudCredentials().refreshAccessToken(
            api,
            requireCloudCredentialOwner(connection, api)
          )
        ).accessToken
      } catch (error) {
        if (
          error instanceof CloudCredentialError &&
          ['credentials_unavailable', 'cloud_auth_expired'].includes(error.code)
        )
          throw new PythonRuntimeLoginRequiredError()
        throw error
      }
    },
    fetch: cloudFetch,
  })
}

function managedPythonRuntime(): Promise<PythonRuntimeManager> {
  pythonRuntimeManagerPromise ??= electronNodeRuntime().then(nodeRuntime => {
    return new PythonRuntimeManager({
      dataDirectory: app.getPath('userData'),
      environment: nodeRuntime.environment,
      resolveDownloads: pythonRuntimeDownloads,
      hasPluginDemand: async () => {
        if (!desktopRuntime || isShuttingDown()) return false
        const result = await desktopRuntime.requestExecutor<{ demanded: boolean }>(
          'runtime.python.has_demand'
        )
        return result.demanded === true
      },
      fetch: cloudFetch,
      resolveProxy: targetUrl => resolveSystemProxy(session.defaultSession, targetUrl),
      log: event => console.info('[python-runtime]', event),
      onStatusChange: status => desktopHostEvents.publish('python-runtime-status', { ...status }),
    })
  })
  return pythonRuntimeManagerPromise
}

async function configuredNodePath(): Promise<string | null> {
  return resolveConfiguredNodePath(await requiredPreferences().read(), process.env)
}

async function readNodeVersion(path: string): Promise<string> {
  const environment = { ...process.env }
  delete environment.ELECTRON_RUN_AS_NODE
  const { stdout } = await execFileAsync(path, ['--version'], {
    env: environment,
    timeout: 5000,
  })
  const output = stdout.trim()
  const match = /^v(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(output)
  if (!match) throw new Error(`Selected executable is not Node.js: ${path}`)
  return match[1]
}

function requiredPreferences(): PreferencesStore {
  if (!preferences) throw new Error('Desktop preferences are unavailable')
  return preferences
}

async function confirmDeviceIdentityRepair(action: 'retry' | 'reset', cloud?: string) {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  const copy = await readNativeDialogCopy(nativeDialogLanguage)
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    message: copy[`cloud_identity_${action}_title`],
    detail: copy[`cloud_identity_${action}_detail`].replace(
      '{{cloud}}',
      cloud ? new URL(cloud).origin : ''
    ),
    buttons: [copy.cancel, copy[`cloud_identity_${action}`]],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  return response === 1
}

function requiredCloudCredentials(): CloudCredentialService {
  if (!cloudCredentials) throw new Error('Desktop cloud credentials are unavailable')
  return cloudCredentials
}

async function invalidatePortableAccount() {
  portableAccountEpoch++
  embeddedBrowser?.passwordGuard?.reset()
  await desktopRuntime?.invalidatePortableAccount()
}

async function changePortableCredentials<T>(change: () => Promise<T>): Promise<T> {
  portableCredentialWrites++
  try {
    await invalidatePortableAccount()
    return await change()
  } finally {
    portableCredentialWrites--
  }
}

function requiredStartupRecovery(): StartupRecoveryService {
  if (!startupRecovery) throw new Error('Startup recovery is unavailable')
  return startupRecovery
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CloudCredentialError('request_failed', `${name} must be a non-empty string`)
  }
  return value.trim()
}

function cloudCredentialFailure(error: unknown): {
  ok: false
  error: { code: string; message: string; status: number | null }
} {
  const credentialError =
    error instanceof CloudCredentialError
      ? error
      : new CloudCredentialError(
          'request_failed',
          error instanceof Error ? error.message : String(error)
        )
  return {
    ok: false,
    error: {
      code: credentialError.code,
      message: credentialError.message,
      status: credentialError.status,
    },
  }
}

function packagedHarnessRuntimePaths(): { cache: string } {
  return {
    cache: join(app.getPath('userData'), 'managed-runtimes', 'dsh'),
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('browser-window-focus', (_event, window) => {
  const label = dshWindowLabels.get(window.webContents.id)
  const workbench = window === mainWindow || (label && workspaceWindows.get(label) === window)
  if (embeddedBrowser && label && (workbench || window === popoutWindow))
    embeddedBrowser.openTargets.focusedWindow = label
  if (workbench) {
    lastFocusedWorkbenchWindow = window
    syncApplicationMenuCapabilities()
  }
})

registerApplicationActivation(app, {
  keepInBackground: () => keepE2EWindowInBackground && !e2eForegroundActivationAllowed,
  openWorkbenchWindow: () => reactivateWorkbenchWindow(lastFocusedWorkbenchWindow),
  diagnostics: windowActivationDiagnostics,
  reportError: error => {
    console.error('[window] failed to reactivate workbench window', error)
  },
})

app.on('before-quit', event => {
  if (applicationShutdown.isExiting) return
  event.preventDefault()
  requestApplicationShutdown(() => app.quit())
})

app.on('quit', () => {
  recordReleaseDiagnostic(
    'application-quit',
    { pid: process.pid, platform: process.platform, osRelease: release() },
    true
  )
  // Electron can finish every JS lifecycle event yet remain stuck in native teardown on
  // physical macOS 26.0-26.4 hosts (electron/electron#52582). Runtime cleanup has already
  // completed before app.quit() reaches this event, so terminate only the stranded host.
  if (requiresMacosQuitWorkaround(process.platform, release())) {
    process.kill(process.pid, 'SIGKILL')
  }
})

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(signal, () => {
    requestApplicationShutdown(() => app.exit(0))
  })
}
