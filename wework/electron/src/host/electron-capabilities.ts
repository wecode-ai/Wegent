import { awayModeOptions, inactiveAwayMode, type AwayMode } from '../shared/away-mode.js'
import { AvatarThemeStore } from './avatar-theme-store.js'
import { handleWorkbenchService } from './workbench-service-request.js'
import { publishPreferences } from './workbench-settings.js'
import type { BrowserDataRange, BrowserRule } from '../shared/browser-profile.js'
import { DevelopmentPreferencesStore } from './development-cloud.js'
import { LOCAL_PROXY_SETTINGS_STORAGE_KEY } from '../shared/local-proxy-config.js'
import { registerModelConfigurationCapabilities } from './model-configuration-capabilities.js'
import { isTaskInputMethod } from './model-interface-runtime.js'
import { openInExternalBrowser } from './external-browser.js'
import type { ModelConfigurationStore } from './model-configuration-store.js'
import {
  acknowledgeNotificationReply,
  enqueueNotificationReply,
  pendingNotificationReplies,
} from './notification-replies.js'
import { registerNotificationReplyE2E } from './notification-reply-e2e.js'
import { McpAppSessions } from './mcp-app-sessions.js'
import { MCP_APP_SCHEME, McpAppDocuments } from './mcp-app-documents.js'
import { setReducedMotion } from './e2e-media-preferences.js'
import { blurE2EWindow, focusE2EWindow } from './e2e-window-focus.js'
import { setE2EWindowSize } from './e2e-window-size.js'
import { withDebuggerSession } from './debugger-session.js'
import { McpDiscoveryNetworkFault } from './e2e-mcp-discovery-fault.js'
import {
  controlInlineVisualizationFrame,
  controlProjectWorkbenchFrame,
} from './e2e-inline-visualization.js'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Notification,
  powerMonitor,
  protocol,
  shell,
  webContents,
  type WebContents,
  type FileFilter,
  type MessageBoxOptions,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from 'electron'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { cpuLoadRatioBetween, cpuTimeSample } from './system-cpu.js'
import { availableMemoryRatio } from './maintenance-memory.js'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  HOST_CAPABILITIES,
  HostCapabilityError,
  HostCapabilityRouter,
  type HostCapability,
} from './capability-router.js'
import type { RendererHealthSnapshot } from './renderer-health.js'
import type { SmartAppManager } from './smart-app-manager.js'
import { observeSmartAppInstall } from './smart-app-install-diagnostics.js'
import type { PreferencesStore } from './preferences-store.js'
import type { RendererStorageStore } from './renderer-storage-store.js'
import { updateDiscoveryHistory } from './discovery-history.js'
import type { OpenAiCatalogStore } from './openai-catalog-store.js'
import type {
  BrowserBounds,
  BrowserOpenSource,
  EmbeddedBrowserManager,
} from './embedded-browser-manager.js'
import type { ComputerUseService } from './computer-use-service.js'
import type { AppshotsService } from './appshots-service.js'
import { LocalAttachmentStore } from './local-attachment-store.js'
import { readLocalFileChunk } from './local-file-reader.js'
import { registerWorkspaceFileActions } from './workspace-file-actions.js'
import { getElectronProcessSnapshot } from './process-diagnostics.js'
import type {
  ProcessExplorerClient,
  ProcessSnapshotOptions,
} from '../vendor/process-explorer/contract.js'
import type { ProcessExplorerWindowSnapshot } from './process-explorer-window-snapshot.js'
import { BACKGROUND_TIMER_THROTTLING_SWITCH } from './window-background-policy.js'
import { sendE2EKey, sendE2EText, type E2EKeyPhase } from './e2e-keyboard.js'
import { inspectWorkspacePaths } from './workspace-path-inspector.js'
import { readClipboardWorkspacePaths } from './workspace-path-clipboard.js'
import { clipboardImageToPngDataUrl } from './clipboard-image-conversion.js'
import {
  FeedbackBundleManager,
  type FeedbackExportRequest,
  type RemoteDeviceLogBundle,
} from './feedback-bundle-manager.js'
import { captureWebContentsDataUrl } from './web-contents-capture.js'
import type { TrayActivation, TrayMenuState, TraySnapshot } from './tray-manager.js'
import type { StartupSplashSnapshot } from './startup-splash.js'
import type { AppUpdateController, WeworkUpdateChannel } from './app-update-service.js'
import type { SchemeQueue } from './scheme-queue.js'
import {
  listLocalWorkspaceOpeners,
  openLocalWorkspace,
  openFileInWorkspaceApp,
  saveCustomWorkspaceOpener,
} from './local-workspace-openers.js'
import {
  getDefaultMacFileOpenerIcon,
  listMacFileOpeners,
  openMacFileWithApplication,
} from './macos-file-openers.js'
import type { DesktopHostEventBroker } from './desktop-host-events.js'
import type { SecureValueStore } from './secure-value-store.js'
import { printWebContents } from './browser-page-actions.js'
import { MAX_BROWSER_LABEL_LENGTH } from './browser-tab-directory.js'
import type { BrowserAnnotationController } from './browser-annotation-controller.js'
import { RotatingLog } from '../runtime/rotating-log.js'
import { registerMicrophoneDiagnostics } from './microphone-diagnostics.js'
import { readMacosMicrophoneChecks } from './macos-microphone-diagnostics.js'
import type { ScopedWeworkSyncRequest } from './wework-sync-request.js'
import type { ApplicationMenu, ApplicationMenuCapabilityState } from './application-menu.js'
import { openApplicationLogDirectory } from './application-log-directory.js'
import {
  showRetainedNotification,
  type ElectronNotificationHandle,
} from './notification-lifecycle.js'
import {
  resolveAllowedMacApplicationPath,
  resolveContainedMacBundleFilePath,
} from './mac-application-icon-path.js'

export { captureWebContentsDataUrl } from './web-contents-capture.js'

export const WEWORK_APP_PRINCIPAL = '@wegent/dsh-app-wework'
export const WEWORK_WORKBENCH_PRINCIPAL = '@wegent/dsh-workbench'

const execFileAsync = promisify(execFile)
const workspaceOpenerIconCache = new Map<string, Promise<string | null>>()

function loadWorkspaceOpenerIcon(path: string): Promise<string | null> {
  const cached = workspaceOpenerIconCache.get(path)
  if (cached) return cached
  const icon = loadPlatformWorkspaceOpenerIcon(path).then(
    value => {
      if (!value) workspaceOpenerIconCache.delete(path)
      return value
    },
    error => {
      workspaceOpenerIconCache.delete(path)
      throw error
    }
  )
  workspaceOpenerIconCache.set(path, icon)
  return icon
}

async function loadPlatformWorkspaceOpenerIcon(path: string): Promise<string | null> {
  if (process.platform === 'darwin') {
    const applicationPath = await resolveAllowedMacApplicationPath(path, {
      homeDirectory: app.getPath('home'),
    })
    if (!applicationPath) return null
    if (path.endsWith('.app')) {
      const bundleIcon = await readMacBundleIcon(applicationPath)
      if (bundleIcon) return bundleIcon
    }
    path = applicationPath
  }
  try {
    const image = await app.getFileIcon(path, { size: 'normal' })
    return image.isEmpty() ? null : image.toDataURL()
  } catch {
    return null
  }
}

async function readMacBundleIcon(applicationPath: string): Promise<string | null> {
  try {
    const infoPlistPath = await resolveContainedMacBundleFilePath(
      applicationPath,
      'Contents',
      'Info.plist'
    )
    if (!infoPlistPath) return null
    const { stdout } = await execFileAsync('/usr/bin/plutil', [
      '-extract',
      'CFBundleIconFile',
      'raw',
      '-o',
      '-',
      infoPlistPath,
    ])
    const iconName = stdout.trim()
    if (!iconName) return null
    const iconPath = await resolveContainedMacBundleFilePath(
      applicationPath,
      'Contents',
      'Resources',
      iconName.endsWith('.icns') ? iconName : `${iconName}.icns`
    )
    if (!iconPath) return null
    const directory = await mkdtemp(join(app.getPath('temp'), 'wework-app-icon-'))
    const outputPath = join(directory, 'icon.png')
    try {
      await execFileAsync('/usr/bin/sips', [
        '-s',
        'format',
        'png',
        '-Z',
        '64',
        iconPath,
        '--out',
        outputPath,
      ])
      return `data:image/png;base64,${(await readFile(outputPath)).toString('base64')}`
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  } catch {
    return null
  }
}

export function e2eOpenDialogOverride(
  environment: NodeJS.ProcessEnv = process.env
): { canceled: false; filePaths: string[] } | null {
  const controlUrl = environment.WEWORK_E2E_CONTROL_URL?.trim()
  const selectedPath = environment.WEWORK_E2E_OPEN_DIALOG_PATH?.trim()
  if (!controlUrl || !selectedPath) return null
  return { canceled: false, filePaths: [resolve(selectedPath)] }
}

export function e2eSaveDialogOverride(
  environment: NodeJS.ProcessEnv = process.env
): { canceled: false; filePath: string } | null {
  const controlUrl = environment.WEWORK_E2E_CONTROL_URL?.trim()
  const selectedPath = environment.WEWORK_E2E_SAVE_DIALOG_PATH?.trim()
  if (!controlUrl || !selectedPath) return null
  return { canceled: false, filePath: resolve(selectedPath) }
}

/** Owner-view region capture limits (8K frame envelope). */
const MAX_CAPTURE_WIDTH = 7680
const MAX_CAPTURE_HEIGHT = 4320
const MAX_CAPTURE_PIXELS = MAX_CAPTURE_WIDTH * MAX_CAPTURE_HEIGHT

/**
 * Capabilities owned by the scoped workbench host pipe. They stay in
 * HOST_CAPABILITIES so they are recognised as invokable name, but must never be
 * granted to the core app principal — otherwise the core router advertises
 * capabilities that only the owner-scoped router implements.
 */
const WORKBENCH_ONLY_CAPABILITIES = ['dshCapture.capabilities', 'dshCapture.ownerRect'] as const

/**
 * The capability set granted to the core app principal. Equivalent to the
 * global allowlist minus the workbench-only capabilities, so the core router
 * never advertises scoped capture that only the owner-scoped router implements.
 */
export function coreGrantedCapabilities(
  capabilities: readonly HostCapability[] = HOST_CAPABILITIES
): readonly HostCapability[] {
  const workbenchOnly = new Set<string>(WORKBENCH_ONLY_CAPABILITIES)
  return capabilities.filter(capability => !workbenchOnly.has(capability))
}

function assertE2EEnabled(control: string): void {
  if (process.env.VITE_WEWORK_E2E !== 'true') {
    throw new HostCapabilityError('e2e_disabled', `${control} are disabled`)
  }
}

/** Host-side process explorer the capability router exposes to the renderer. */
export type ProcessExplorerHostService = ProcessExplorerClient

export interface ElectronDesktopServices {
  openAiCatalog: OpenAiCatalogStore
  modelConfiguration?: ModelConfigurationStore
  syncLocalModels?: () => Promise<void>
  requestModelRuntime?: (input: Record<string, unknown>) => Promise<unknown>
  submitTaskInput?: (method: string, params: Record<string, unknown>) => Promise<unknown>
  registerMcpAppCleanup?: (cleanup: () => Promise<void>) => void
  executorPid?: () => number | null
  requestMcpApp?: (payload: Record<string, unknown>) => Promise<unknown>
  executorHome: string
  appshots?: AppshotsService
  processExplorer: ProcessExplorerHostService
  appUpdates?: AppUpdateController
  browserAnnotations?: BrowserAnnotationController
  applicationMenu?: () => ApplicationMenu | null
  updateApplicationMenuCapabilities?: (
    label: string,
    capabilities: ApplicationMenuCapabilityState
  ) => void
  updateApplicationMenuLanguage?: (language: string) => void
  events: DesktopHostEventBroker
  feedback: FeedbackBundleManager
  quitApplication: () => void
  relaunchApplication: () => void
  openRuntimeTask: (taskAddressId: string) => void
  secureStorage: SecureValueStore
  cleanupStaleTemporaryImages: () => Promise<void>
  approveTemporaryConnection?: (source: string, scope: string, account: string) => Promise<unknown>
  confirmRemoteTemporaryConnection?: (spec: string) => Promise<boolean>
  temporaryConnectionApproval?: (
    action: 'list' | 'restore' | 'revoke',
    scope: string,
    account: string,
    digest?: string
  ) => Promise<unknown>
  coreDshPlugins: () => CoreDshPluginService | null
  pluginDevelopment: () => PluginDevelopmentService | null
  pendingSchemes: SchemeQueue
  openScheme: (url: string) => void
  takePendingWorkspaceOpenRequests?: () => Array<{ path: string; label?: string }>
  updatePreferences?: (
    patch: Record<string, unknown>,
    expectedTelemetryConsentRevision?: number
  ) => Promise<Record<string, unknown>>
  weworkSyncAccountScope?: (apiBaseUrl?: string) => Promise<{
    accountScope: string
    apiBaseUrl: string
  }>
  weworkSyncCreatePersonalTask?: (createParams: Record<string, unknown>) => Promise<unknown>
  weworkSyncRespondToPersonalApproval?: (
    approvalParams: Record<string, unknown>
  ) => Promise<unknown>
  weworkSyncSendPersonalMessage?: (sendParams: Record<string, unknown>) => Promise<unknown>
  weworkSyncReadPortableFeed?: (
    accountScope: string,
    query: Record<string, unknown>
  ) => Promise<unknown>
  weworkSyncRequest?: (request: ScopedWeworkSyncRequest) => Promise<unknown>
}

interface ElectronNotificationInput {
  title: string
  body: string
  url?: string
  taskAddressId?: string
  reply?: { interactionId: string; accountKey: string; placeholder: string }
}

export function activateElectronNotification(
  input: ElectronNotificationInput,
  navigation: Pick<ElectronDesktopServices, 'openScheme' | 'openRuntimeTask'>
): void {
  if (input.url) {
    console.info('[notification] opening notification destination')
    navigation.openScheme(input.url)
  } else if (input.taskAddressId) {
    navigation.openRuntimeTask(input.taskAddressId)
  }
}

export function showElectronNotification(
  input: ElectronNotificationInput,
  navigation: Pick<ElectronDesktopServices, 'openScheme' | 'openRuntimeTask'> & {
    events?: ElectronDesktopServices['events']
  },
  createNotification: (options: {
    title: string
    body: string
    hasReply?: boolean
    replyPlaceholder?: string
  }) => ElectronNotificationHandle = options => new Notification(options)
): void {
  if (input.url && !input.url.startsWith('wework://')) {
    throw new HostCapabilityError(
      'invalid_notification_url',
      'Notification links must use wework://'
    )
  }
  const notification = createNotification({
    title: input.title,
    body: input.body,
    ...(input.reply ? { hasReply: true, replyPlaceholder: input.reply.placeholder } : {}),
  })
  showRetainedNotification(
    notification,
    input.url || input.taskAddressId
      ? () => activateElectronNotification(input, navigation)
      : undefined,
    input.reply && input.url
      ? text => {
          enqueueNotificationReply({
            interactionId: input.reply!.interactionId,
            accountKey: input.reply!.accountKey,
            text,
            url: input.url!,
          })
          navigation.events?.publish('notification-reply', {})
        }
      : undefined,
    () => {
      navigation.events?.publish('notification-lifecycle', { status: 'failed' })
    }
  )
}

export interface CoreDshPluginService {
  listCoreDshPlugins(): Promise<unknown>
  installCoreDshPlugin(spec: string): Promise<unknown>
  updateCoreDshPlugin(name: string): Promise<unknown>
  setCoreDshPluginEnabled(name: string, enabled: boolean): Promise<unknown>
  uninstallCoreDshPlugin(name: string): Promise<unknown>
}

export interface PluginDevelopmentService {
  classify(sourceRoot: string): Promise<unknown>
  deleteData(): Promise<void>
  focus(): Promise<void>
  initialize(sourceRoot: string): Promise<unknown>
  list(): Promise<unknown>
  observe(sourceRoot: string | null): Promise<unknown>
  openDevTools(): Promise<void>
  openLogDirectory(): Promise<void>
  restartCoreDsh(): Promise<void>
  start(sourceRoot: string): Promise<unknown>
  stop(): Promise<void>
  validate(sourceRoot: string): Promise<unknown>
}

export interface ElectronE2EHost {
  disconnectMcpAppSession?: (sessionId: string) => void
  capturePopout: () => Promise<string>
  captureTarget: (windowLabel: string) => WebContents | null
  /** Resolves a workbench window by its renderer label; `null` once it is gone. */
  labeledWindow: (windowLabel: string) => BrowserWindow | null
  cancelCloseToTray: () => Promise<void>
  closeToTray: () => Promise<void>
  closeStartupSplash: () => boolean
  completeSystemDragDrop: (
    payload: {
      action: 'new-chat' | 'follow-up' | 'stash'
      text: string | null
      paths: string[]
    },
    presentationId?: number
  ) => Promise<boolean | void>
  dismissPopout: () => void
  dismissSystemDragPanel: (presentationId: number | null, inputAt?: number) => boolean | void
  focusMainWindow: () => void | Promise<void>
  focusWindow: (windowLabel: string) => void
  hideMainWindow: () => Promise<void>
  openProcessExplorer: () => void | Promise<void>
  setProcessExplorerAlwaysOnTop: (alwaysOnTop: boolean) => { alwaysOnTop: boolean }
  computerUsePanelWindow: (kind: 'guide' | 'preview') => BrowserWindow | null
  processExplorerWindowSnapshot: () => Promise<ProcessExplorerWindowSnapshot>
  setProcessExplorerWindowSize: (width: number, height: number) => void
  closeProcessExplorerWindow: () => void
  setProcessExplorerWindowHidden: (hidden: boolean) => void
  spawnProcessExplorerFixture: () => Promise<{ pid: number }>
  stopProcessExplorerFixture: () => Promise<{ stopped: boolean }>
  dockVisible: () => boolean
  getSystemDragContext: () => { conversationTitle: string | null; presentationId: number | null }
  runtimeDiagnostics: () => {
    coreDshPid: number | null
    executorPid: number | null
    workbenchRuntimes: unknown[]
  }
  rendererStartupReady: (source: 'task-list' | 'task-list-error' | 'other') => void | Promise<void>
  rendererStartupFailed: (failure: {
    message: string
    stack?: string
    source: string
  }) => void | Promise<void>
  startupSplashSnapshot: () => StartupSplashSnapshot | null
  startupSplashInspect: () => Promise<Record<string, unknown>>
  startupSplashClick: (testId: string) => Promise<void>
  startupSplashSize: (
    width: number,
    height: number
  ) => Promise<{ width: number; height: number; maximized: boolean }>
  startupLogPath: (path: string | null) => void
  trayActivate: (activation: TrayActivation) => boolean
  traySetState: (state: TrayMenuState) => void
  traySnapshot: () => (TraySnapshot & { dockBadge: string | null }) | null
  scheduleCoreDshRestart: () => void
  openWorkspace: (input: { label: string; route: string; title: string }) => Promise<void>
  showMain: () => Promise<void>
  closeWorkspace: (label: string) => void
  openPopoutTaskInMain: (taskAddressId: string) => void
  popoutWindowSnapshot: () => {
    bounds: { width: number; height: number } | null
    exists: boolean
    focused: boolean
    visible: boolean
    windowId: number | null
    webContentsId: number | null
  }
  setSystemDragContext: (context: { conversationTitle: string | null }) => void
  setPopoutMode: (mode: 'composer' | 'menu' | 'conversation') => void
  setSystemSleepEnabled: (enabled: boolean) => void
  getAwayMode: () => AwayMode
  setAwayMode: (option: keyof AwayMode, enabled: boolean) => Promise<AwayMode>
  setSystemSleepTaskActive: (source: string, active: boolean) => void
  showPopout: () => Promise<void>
  showSystemDragPanel: () => number | void | Promise<number | void>
  systemDragPanelVisible: () => boolean
  takePendingSystemDrops: (windowLabel: string) => Array<{
    action: 'new-chat' | 'follow-up' | 'stash'
    text: string | null
    paths: string[]
  }>
  workspaceWindowSnapshots: () => Array<{
    label: string
    focused: boolean
    visible: boolean
  }>
}

export function createElectronCapabilityRouter(
  window: () => BrowserWindow | null,
  rendererHealth: () => RendererHealthSnapshot,
  smartApps: () => SmartAppManager | null,
  preferences: PreferencesStore,
  rendererStorage: RendererStorageStore,
  browser: EmbeddedBrowserManager,
  computerUse: ComputerUseService,
  desktopServices: ElectronDesktopServices,
  e2eHost: ElectronE2EHost = {
    capturePopout: () => Promise.reject(new Error('Popout Window is unavailable')),
    captureTarget: () => null,
    labeledWindow: () => null,
    cancelCloseToTray: () => Promise.reject(new Error('Close to tray is unavailable')),
    closeToTray: () => Promise.reject(new Error('Close to tray is unavailable')),
    closeStartupSplash: () => false,
    completeSystemDragDrop: () => Promise.reject(new Error('System drag is unavailable')),
    dismissPopout: () => undefined,
    dismissSystemDragPanel: () => undefined,
    focusMainWindow: () => undefined,
    focusWindow: () => undefined,
    hideMainWindow: () => Promise.reject(new Error('Main window backgrounding is unavailable')),
    openProcessExplorer: () =>
      Promise.reject(new Error('The process explorer window is unavailable')),
    setProcessExplorerAlwaysOnTop: () => ({ alwaysOnTop: false }),
    computerUsePanelWindow: () => null,
    processExplorerWindowSnapshot: async () => ({
      exists: false,
      visible: false,
      applicationPid: process.pid,
      url: '',
      windowLabel: '',
      windowWidth: 0,
      windowHeight: 0,
      alwaysOnTop: false,
      menuBarVisible: false,
      visibility: '',
      summary: '',
      rows: [],
      testIds: [],
      text: '',
      layout: { viewportWidth: 0, tableClientWidth: 0, tableScrollWidth: 0 },
    }),
    setProcessExplorerWindowSize: () => undefined,
    closeProcessExplorerWindow: () => undefined,
    setProcessExplorerWindowHidden: () => undefined,
    spawnProcessExplorerFixture: () =>
      Promise.reject(new Error('The process explorer fixture is unavailable')),
    stopProcessExplorerFixture: () => Promise.resolve({ stopped: false }),
    dockVisible: () => true,
    getSystemDragContext: () => ({ conversationTitle: null, presentationId: null }),
    runtimeDiagnostics: () => ({
      coreDshPid: null,
      developmentPlugin: null,
      executorPid: null,
      workbenchRuntimes: [],
    }),
    rendererStartupReady: () => undefined,
    rendererStartupFailed: () => undefined,
    startupSplashSnapshot: () => null,
    startupSplashInspect: () => Promise.reject(new Error('Startup splash is unavailable')),
    startupSplashClick: () => Promise.reject(new Error('Startup splash is unavailable')),
    startupSplashSize: () => Promise.reject(new Error('Startup splash is unavailable')),
    startupLogPath: () => undefined,
    trayActivate: () => false,
    traySetState: () => undefined,
    traySnapshot: () => null,
    scheduleCoreDshRestart: () => undefined,
    openWorkspace: () => Promise.reject(new Error('Workspace windows are unavailable')),
    showMain: () => Promise.reject(new Error('Main window is unavailable')),
    closeWorkspace: () => {
      throw new Error('Workspace windows are unavailable')
    },
    openPopoutTaskInMain: () => undefined,
    popoutWindowSnapshot: () => ({
      bounds: null,
      exists: false,
      focused: false,
      visible: false,
      windowId: null,
      webContentsId: null,
    }),
    setSystemDragContext: () => undefined,
    setPopoutMode: () => undefined,
    setSystemSleepEnabled: () => undefined,
    getAwayMode: () => inactiveAwayMode,
    setAwayMode: async () => {
      throw new Error('Away mode is unavailable')
    },
    setSystemSleepTaskActive: () => undefined,
    showPopout: () => Promise.reject(new Error('Popout Window is unavailable')),
    showSystemDragPanel: () => Promise.reject(new Error('System drag is unavailable')),
    systemDragPanelVisible: () => false,
    takePendingSystemDrops: () => [],
    workspaceWindowSnapshots: () => [],
  }
): HostCapabilityRouter {
  const router = new HostCapabilityRouter()
  const attachments = new LocalAttachmentStore(
    join(desktopServices.executorHome, 'workspace', 'attachments', 'draft')
  )
  const filePreviewLog = new RotatingLog({
    path: join(app.getPath('logs'), 'file-preview.log'),
    maxBytes: 2 * 1024 * 1024,
    retainedFiles: 2,
  })
  const modelLoadingLog = new RotatingLog({
    path: join(app.getPath('logs'), 'model-loading.log'),
    maxBytes: 2 * 1024 * 1024,
    retainedFiles: 2,
  })
  let activeIsolatedClipboardLease: string | null = null
  router.grant(WEWORK_APP_PRINCIPAL, coreGrantedCapabilities())
  registerModelConfigurationCapabilities(
    router,
    window,
    desktopServices.secureStorage,
    desktopServices.events,
    desktopServices.modelConfiguration,
    desktopServices.syncLocalModels,
    desktopServices.requestModelRuntime
  )
  registerMicrophoneDiagnostics(router, readMacosMicrophoneChecks)

  router.register('navigation.pendingSchemes', () => desktopServices.pendingSchemes.read())
  router.register('navigation.acknowledgeScheme', params => {
    const id = integerParam(params, 'id')
    if (id !== undefined) desktopServices.pendingSchemes.acknowledge(id)
  })
  router.register('app.getVersion', () => ({ version: app.getVersion() }))
  router.register('app.quit', (_params, context) => {
    context.deferUntilResponseSent(desktopServices.quitApplication)
  })
  router.register('app.relaunch', (_params, context) => {
    context.deferUntilResponseSent(desktopServices.relaunchApplication)
  })
  router.register('desktop.events', params => {
    // A read-only baseline lets a fresh renderer start after history without
    // marking events as read or replaying the broker's retained buffer.
    if (params.baseline === true) {
      return {
        events: [],
        latestSequence: desktopServices.events.latestSequence(),
        historyLost: false,
      }
    }
    return params.wait === true
      ? desktopServices.events.wait(integerParam(params, 'after') ?? 0)
      : desktopServices.events.read(integerParam(params, 'after') ?? 0)
  })
  router.register('renderer.startupReady', params => {
    const source = optionalStringParam(params, 'source')
    return e2eHost.rendererStartupReady(
      source === 'task-list' || source === 'task-list-error' ? source : 'other'
    )
  })
  router.register('renderer.startupFailed', params =>
    e2eHost.rendererStartupFailed({
      message: optionalStringParam(params, 'message') ?? 'Desktop frontend failed to initialize',
      source: optionalStringParam(params, 'source') ?? 'renderer_initialize',
      ...(optionalStringParam(params, 'stack')
        ? { stack: optionalStringParam(params, 'stack') }
        : {}),
    })
  )
  router.register('diagnostics.filePreview', params => {
    const event = recordParam(params, 'event')
    return filePreviewLog.write('supervisor', JSON.stringify(event))
  })
  router.register('diagnostics.modelLoading', params => {
    const events = params.events
    if (!Array.isArray(events) || events.length > 200) invalidParam('events')
    return modelLoadingLog.write('supervisor', JSON.stringify({ events }))
  })
  registerAppUpdateCapabilities(router, desktopServices.appUpdates)
  router.register('attachment.begin', params =>
    attachments.begin(
      stringParam(params, 'filename'),
      requiredIntegerParam(params, 'size'),
      optionalStringParam(params, 'uploadId'),
      params.temporary === true
    )
  )
  router.register('attachment.append', params =>
    attachments.append(
      stringParam(params, 'uploadId'),
      requiredIntegerParam(params, 'offset'),
      stringParam(params, 'chunkBase64'),
      optionalStringParam(params, 'appendId')
    )
  )
  router.register('attachment.finish', params =>
    attachments.finish(stringParam(params, 'uploadId'))
  )
  router.register('attachment.abort', params => attachments.abort(stringParam(params, 'uploadId')))
  router.register('browser.open', params => {
    const observer =
      params.viewportObserver === undefined ? undefined : recordParam(params, 'viewportObserver')
    const source = browserOpenSourceParam(params)
    const agentAttributed = booleanParam(params, 'agentAttributed')
    return browser.open({
      ownerLabel: optionalStringParam(params, 'ownerLabel') ?? undefined,
      label: stringParam(params, 'label'),
      url: stringParam(params, 'url'),
      bounds: browserBoundsParam(params),
      visible: booleanParam(params, 'visible') ?? true,
      navigateExisting: booleanParam(params, 'navigateExisting') ?? true,
      rightWorkspacePanel: booleanParam(params, 'rightWorkspacePanel'),
      ...(source ? { source } : {}),
      ...(agentAttributed ? { agentAttributed: true } : {}),
      pageFindEnabled: booleanParam(params, 'pageFindEnabled'),
      ...(observer && {
        viewportObserver: {
          id: stringParam(observer, 'id'),
          windowLabel: stringParam(observer, 'windowLabel'),
        },
      }),
    })
  })
  router.register('browser.openExternal', params =>
    openInExternalBrowser(stringParam(params, 'url'))
  )
  router.register('browser.setRightPanelShortcut', params =>
    browser.setRightPanelShortcut(
      stringParam(params, 'windowLabel'),
      nullableStringParam(params, 'key') ?? null
    )
  )
  registerBrowserAnnotationCapabilities(router, desktopServices.browserAnnotations)
  router.register('browser.setFindOpen', params =>
    browser.setFindOpen(
      stringParam(params, 'label'),
      booleanParam(params, 'open') ?? false,
      booleanParam(params, 'enabled') ?? false
    )
  )
  router.register('browser.setBounds', params =>
    browser.setBounds(
      stringParam(params, 'label'),
      browserBoundsParam(params),
      booleanParam(params, 'visible') ?? true
    )
  )
  router.register('browser.setDeviceMetrics', params => {
    const width = nullableIntegerParam(params, 'width')
    const height = nullableIntegerParam(params, 'height')
    const scale = nullableNumberParam(params, 'scale')
    const hasMetrics = width != null || height != null || scale != null
    if (hasMetrics && (width == null || height == null || scale == null)) {
      invalidParam('browser.setDeviceMetrics')
    }
    return browser.setDeviceMetrics(
      stringParam(params, 'label'),
      hasMetrics
        ? { width: width as number, height: height as number, scale: scale as number }
        : null
    )
  })
  router.register('browser.completeViewportResize', params =>
    browser.completeViewportResize(
      stringParam(params, 'label'),
      stringParam(params, 'id'),
      optionalStringParam(params, 'error')
    )
  )
  router.register('browser.setViewportObservers', params => {
    const windowLabel = stringParam(params, 'windowLabel')
    const observed = requiredBooleanParam(params, 'observed')
    if (windowLabel !== params.windowLabel) invalidParam('windowLabel')
    const targets = browserTargets(params, 'observerId', (label, observerId) => ({
      label,
      observerId,
    }))
    for (const { label, observerId } of targets)
      browser.setViewportObserver(label, observerId, windowLabel, observed)
  })
  router.register('browser.navigate', params => {
    const source = browserOpenSourceParam(params)
    const agentAttributed = booleanParam(params, 'agentAttributed') === true
    const actor = source === 'agent' || agentAttributed ? 'agent' : source ? 'user' : undefined
    return browser.navigate(
      stringParam(params, 'label'),
      stringParam(params, 'url'),
      actor ? { actor } : undefined
    )
  })
  router.register('browser.takeDraftImage', params =>
    browser.takeDraftImage(stringParam(params, 'label'), stringParam(params, 'id'))
  )
  router.register('browser.newWindow', async params => {
    const contents = browser.webContents(stringParam(params, 'label'))
    const url = stringParam(params, 'url')
    if (contents.getURL() !== url) throw new Error('The page changed before opening the window')
    const { openBrowserWindow } = await import('./browser-window.js')
    return openBrowserWindow(contents, url)
  })
  router.register('browser.stop', params => browser.stopFromToolbar(stringParam(params, 'label')))
  router.register('browser.print', async params => {
    const contents = browser.webContents(stringParam(params, 'label'))
    await printWebContents(contents)
  })
  router.register('browser.copyScreenshot', async params => {
    const contents = browser.webContents(stringParam(params, 'label'))
    const image = await contents.capturePage()
    if (image.isEmpty()) throw new Error('The browser view is empty.')
    clipboard.writeImage(image)
  })
  router.register('browser.setMuted', params =>
    browser.setMuted(stringParam(params, 'label'), booleanParam(params, 'muted') === true)
  )
  router.register('browser.profile', params => {
    const profile = browser.profile
    switch (stringParam(params, 'operation')) {
      case 'extensions':
        return browser.extensions.list()
      case 'pinnedExtensions':
        return browser.extensions.pinned()
      case 'openExtension':
        return browser.extensions.open(stringParam(params, 'key'))
      case 'manageExtension':
        return browser.extensions.update(
          requiredWindow(window),
          stringParam(params, 'action'),
          optionalStringParam(params, 'key'),
          booleanParam(params, 'enabled'),
          optionalStringParam(params, 'language')
        )
      case 'import':
        return browser.importBrowserData(stringParam(params, 'kind'), params.rows)
      case 'rules':
        return profile.listRules(stringParam(params, 'origin'))
      case 'origins':
        return profile.origins(optionalStringParam(params, 'after'))
      case 'setRule':
        return browser.setSiteRule(recordParam(params, 'rule') as unknown as BrowserRule)
      case 'display':
        return profile.display()
      case 'setDisplay':
        return browser.setDisplay(recordParam(params, 'patch'))
      case 'bookmark':
        return profile.bookmark(stringParam(params, 'url')) ?? null
      case 'bookmarks':
        return profile.bookmarks(
          optionalStringParam(params, 'text'),
          integerParam(params, 'limit'),
          params.before
            ? {
                time: integerParam(recordParam(params, 'before'), 'time') ?? 0,
                id: stringParam(recordParam(params, 'before'), 'id'),
                rowid: integerParam(recordParam(params, 'before'), 'rowid'),
              }
            : undefined
        )
      case 'saveBookmark':
        return browser.saveBookmark(recordParam(params, 'bookmark'))
      case 'removeBookmark':
        return browser.removeBookmark(stringParam(params, 'id'))
      default:
        throw new Error('Unsupported browser profile operation.')
    }
  })
  router.register('browser.searchDownloads', params =>
    browser.downloads.search(
      optionalStringParam(params, 'text') ?? '',
      params.before
        ? {
            time: integerParam(recordParam(params, 'before'), 'time') ?? 0,
            id: stringParam(recordParam(params, 'before'), 'id'),
            rowid: integerParam(recordParam(params, 'before'), 'rowid'),
          }
        : undefined
    )
  )
  router.register('browser.reload', params => {
    const source = browserOpenSourceParam(params)
    const agentAttributed = booleanParam(params, 'agentAttributed') === true
    return browser.reload(
      stringParam(params, 'label'),
      booleanParam(params, 'ignoreCache') === true,
      source === 'agent' || agentAttributed ? 'agent' : 'user'
    )
  })
  router.register('browser.goBack', params => browser.goBack(stringParam(params, 'label')))
  router.register('browser.goForward', params => browser.goForward(stringParam(params, 'label')))
  registerBrowserHistoryCapabilities(router, browser)
  router.register('browser.setZoom', params =>
    browser.setZoom(stringParam(params, 'label'), numberParam(params, 'scaleFactor'))
  )
  router.register('browser.evaluate', params => {
    const label = stringParam(params, 'label')
    const expression = stringParam(params, 'expression')
    return browser.evaluate(label, expression)
  })
  router.register('browser.pageState', params => browser.state(stringParam(params, 'label')))
  router.register('browser.agentApprovalStates', () => browser.agentApprovalStates())
  router.register('browser.relabel', params =>
    browser.relabel(
      stringParam(params, 'fromLabel'),
      stringParam(params, 'toLabel'),
      optionalStringParam(params, 'ownerLabel') ?? undefined
    )
  )
  router.register('browser.setActiveTab', params =>
    browser.setActiveTab(
      stringParam(params, 'baseLabel'),
      nullableStringParam(params, 'activeTabLabel') ?? null,
      params.foreground === true
    )
  )
  router.register('browser.setAgentControlPaused', params => {
    const label = stringParam(params, 'label')
    if (!booleanParam(params, 'paused')) return browser.resumeAgent(label)
    browser.setAgentControlPaused(label, true, booleanParam(params, 'cancelHandoff') === true)
  })
  router.register('browser.resolveAgentApproval', params =>
    browser.resolveAgentApproval(
      stringParam(params, 'label'),
      stringParam(params, 'approvalId'),
      booleanParam(params, 'approved') ?? false
    )
  )
  router.register('browser.notifyAgentCursorArrived', params =>
    browser.notifyAgentCursorArrived(
      stringParam(params, 'label'),
      integerParam(params, 'moveSequence') ?? 0
    )
  )
  router.register('browser.close', params =>
    browser.close(stringParam(params, 'label'), optionalStringParam(params, 'expectedNativeLabel'))
  )
  router.register('browser.closeMany', params => {
    const targets = browserTargets(params, 'nativeLabel', (label, nativeLabel) => ({
      label,
      nativeLabel,
    }))
    browser.closeMany(targets)
  })
  router.register('browser.clearData', params =>
    browser.clearData(
      nullableStringArrayParam(params, 'dataKinds') ?? null,
      optionalStringParam(params, 'range') as BrowserDataRange | undefined
    )
  )
  router.register('browser.capture', params => {
    const label = stringParam(params, 'label')
    return browser.capture(label)
  })
  router.register('browser.pauseDownload', params =>
    browser.downloads.pause(stringParam(params, 'id'))
  )
  router.register('browser.resumeDownload', params =>
    browser.downloads.resume(stringParam(params, 'id'))
  )
  router.register('browser.deleteDownload', params =>
    browser.downloads.delete(stringParam(params, 'id'))
  )
  router.register('browser.listDownloads', () => browser.downloads.list())
  router.register('browser.removeDownloadRecord', params =>
    browser.downloads.removeRecord(stringParam(params, 'id'))
  )
  router.register('browser.openDownload', params =>
    browser.downloads.openFile(stringParam(params, 'id'), false)
  )
  router.register('browser.revealDownload', params =>
    browser.downloads.openFile(stringParam(params, 'id'), true)
  )
  router.register('browser.openDownloadsFolder', () => browser.openDownloadsFolder())
  router.register('browser.setRequestHeaderRule', params =>
    browser.setRequestHeaderRule({
      id: stringParam(params, 'id'),
      origins: stringArrayParam(params, 'origins') ?? [],
      pathPrefixes: stringArrayParam(params, 'pathPrefixes') ?? [],
      headers: stringRecordParam(params, 'headers'),
      expiresAt: nullableIntegerParam(params, 'expiresAt'),
      allowInsecure: booleanParam(params, 'allowInsecure') ?? false,
    })
  )
  router.register('browser.removeRequestHeaderRule', params =>
    browser.removeRequestHeaderRule(stringParam(params, 'id'))
  )
  router.register('browser.projectPost', async (params, context) => {
    if (context.principal !== WEWORK_APP_PRINCIPAL) throw new Error('Private browser operation')
    const { projectPost } = await import('./project-source-post.js')
    return projectPost(params)
  })
  router.register('browser.projectPage', async (params, context) => {
    const { projectPage } = await import('./project-source-browser.js')
    return projectPage(params, context.principal)
  })
  router.register('browser.readProjectTable', async params => {
    const { readProjectTable } = await import('./project-source-table.js')
    return readProjectTable(
      stringParam(params, 'url'),
      numberParam(params, 'table'),
      params.headersOnly === true
    )
  })
  router.register('browser.createBackgroundPage', params =>
    browser.createBackgroundPage(stringParam(params, 'id'))
  )
  router.register('browser.navigateBackgroundPage', params =>
    browser.navigateBackgroundPage(stringParam(params, 'id'), stringParam(params, 'url'))
  )
  router.register('browser.setBackgroundPageUserAgent', params =>
    browser.setBackgroundPageUserAgent(stringParam(params, 'id'), stringParam(params, 'userAgent'))
  )
  router.register('browser.backgroundPageState', params =>
    browser.backgroundPageState(stringParam(params, 'id'))
  )
  router.register('browser.closeBackgroundPage', params =>
    browser.closeBackgroundPage(stringParam(params, 'id'))
  )
  router.register('secureStorage.get', params =>
    desktopServices.secureStorage.get(stringParam(params, 'key'))
  )
  router.register('secureStorage.set', async params => {
    await desktopServices.secureStorage.set(
      stringParam(params, 'key'),
      stringParam(params, 'value')
    )
    return { stored: true }
  })
  router.register('secureStorage.delete', async params => {
    await desktopServices.secureStorage.delete(stringParam(params, 'key'))
    return { deleted: true }
  })
  router.register('clipboard.readWorkspacePaths', params =>
    readClipboardWorkspacePaths(stringArrayParam(params, 'fallbackPaths') ?? [])
  )
  router.register('clipboard.convertImageToPng', params =>
    clipboardImageToPngDataUrl(
      rawStringParam(params, 'dataBase64'),
      stringParam(params, 'fileName'),
      optionalStringParam(params, 'mimeType') ?? ''
    )
  )
  router.register('clipboard.writeText', params =>
    clipboard.writeText(rawStringParam(params, 'text'))
  )
  router.register('isolatedClipboard.activate', params => {
    const leaseId = stringParam(params, 'leaseId')
    const targetWindow = requiredWindow(window)
    if (!targetWindow.isFocused()) {
      throw new HostCapabilityError(
        'window_not_focused',
        'The isolated clipboard is available only while the Wework window is focused'
      )
    }
    activeIsolatedClipboardLease = leaseId
    return { active: true }
  })
  router.register('isolatedClipboard.deactivate', params => {
    const leaseId = stringParam(params, 'leaseId')
    if (activeIsolatedClipboardLease === leaseId) activeIsolatedClipboardLease = null
    return { active: false }
  })
  router.register('isolatedClipboard.readText', params => {
    requireActiveIsolatedClipboardLease(activeIsolatedClipboardLease, params, window)
    return clipboard.readText()
  })
  router.register('isolatedClipboard.writeText', async params => {
    requireActiveIsolatedClipboardLease(activeIsolatedClipboardLease, params, window)
    await clipboard.writeText(rawStringParam(params, 'text'))
    return { written: true }
  })
  const appshots = desktopServices.appshots
  const requireAppshots = (): AppshotsService => {
    if (!appshots) {
      throw new HostCapabilityError('capability_unavailable', 'Appshots are unavailable')
    }
    return appshots
  }
  router.register('appshots.getStatus', () => requireAppshots().status())
  router.register('appshots.capture', () => requireAppshots().capture())
  router.register('appshots.openPermissionSettings', params => {
    const permission = enumParam(params, 'permission', ['screenCapture', 'accessibility'])
    if (permission !== 'screenCapture' && permission !== 'accessibility') {
      throw new HostCapabilityError('invalid_params', 'permission is required')
    }
    return requireAppshots().openPermissionSettings(permission)
  })
  router.register('computerUse.listApps', params =>
    computerUse.listApps(params.after === undefined ? undefined : stringParam(params, 'after'))
  )
  router.register('computerUse.resolveApp', params => {
    const decision = enumParam(params, 'decision', ['deny', 'once', 'session', 'always'])
    if (!decision || Object.keys(params).length !== 2) invalidParam('decision')
    return computerUse.resolveApp(
      requiredWindow(window),
      stringParam(params, 'requestId'),
      decision
    )
  })
  router.register('computerUse.revokeApp', params =>
    computerUse.revokeApp(requiredWindow(window), stringParam(params, 'id'))
  )
  router.register('computerUse.status', () => computerUse.status())
  router.register('computerUse.requestPermissions', () =>
    computerUse.requestPermissions(requiredWindow(window))
  )
  router.register('computerUse.copyPermissionAppPath', params => {
    if (Object.keys(params).length) invalidParam('computerUse.copyPermissionAppPath')
    return computerUse.copyPermissionAppPath(requiredWindow(window))
  })
  router.register('computerUse.takeOver', () => computerUse.pauseCurrentAction())
  router.register('computerUse.revealPermissionApp', params => {
    if (Object.keys(params).length) invalidParam('computerUse.revealPermissionApp')
    return computerUse.revealPermissionApp(requiredWindow(window))
  })
  router.register('computerUse.setBackgroundOnly', params =>
    computerUse.setBackgroundOnly(requiredBooleanParam(params, 'enabled'))
  )
  router.register('computerUse.setPreviewEnabled', params =>
    computerUse.setPreviewEnabled(requiredBooleanParam(params, 'enabled'))
  )
  router.register('computerUse.verifyPreview', () =>
    computerUse.verifyPreview(requiredWindow(window))
  )
  router.register('computerUse.resume', () => computerUse.resume())
  router.register('computerUse.setEnabled', async params => {
    const enabled = booleanParam(params, 'enabled') ?? false
    await preferences.update({ computerUseEnabled: enabled })
    return computerUse.setEnabled(enabled)
  })
  router.register('computerUse.openAccessibilitySettings', () =>
    computerUse.openAccessibilitySettings()
  )
  router.register('computerUse.openScreenRecordingSettings', () =>
    computerUse.openScreenRecordingSettings()
  )
  router.register('computerUse.stopCurrentAction', () => computerUse.stopCurrentAction())
  registerDesktopServiceCapabilities(router, desktopServices, {
    openLogDirectory: async () => {
      try {
        await openApplicationLogDirectory()
      } catch (error) {
        throw new HostCapabilityError(
          'open_log_directory_failed',
          error instanceof Error ? error.message : String(error)
        )
      }
    },
    openDevTools: () => {
      const contents = requiredWindow(window).webContents
      if (contents.isDestroyed()) {
        throw new HostCapabilityError('window_unavailable', 'Desktop web contents are unavailable')
      }
      contents.openDevTools({ mode: 'detach', activate: true })
    },
    openProcessExplorer: () => e2eHost.openProcessExplorer(),
    setProcessExplorerAlwaysOnTop: value => e2eHost.setProcessExplorerAlwaysOnTop(value),
  })
  router.register('e2e.capturePopoutWindow', () => e2eHost.capturePopout())
  router.register('e2e.capturePrimaryView', async params => {
    const windowLabel = optionalStringParam(params, 'windowLabel') ?? 'main'
    const contents = e2eHost.captureTarget(windowLabel)
    if (!contents || contents.isDestroyed()) {
      throw new HostCapabilityError('e2e_view_unavailable', 'Primary DSH view is unavailable')
    }
    return captureWebContentsDataUrl(contents, { preferDebugger: true })
  })
  router.register('e2e.captureWorkspaceWindow', async params => {
    const requestedLabel = optionalStringParam(params, 'windowLabel')
    const label = requestedLabel ?? e2eHost.workspaceWindowSnapshots()[0]?.label
    if (!label) {
      throw new HostCapabilityError(
        'e2e_workspace_window_unavailable',
        'Workspace Window is unavailable'
      )
    }
    const contents = e2eHost.captureTarget(label)
    if (!contents || contents.isDestroyed()) {
      throw new HostCapabilityError(
        'e2e_workspace_view_unavailable',
        `Workspace DSH view is unavailable: ${label}`
      )
    }
    return captureWebContentsDataUrl(contents, { preferDebugger: true })
  })
  router.register('e2e.closeMainWindow', () => requiredWindow(window).close())
  router.register('e2e.closeStartupSplash', () => {
    if (!e2eHost.closeStartupSplash()) {
      throw new HostCapabilityError(
        'e2e_startup_splash_unavailable',
        'The startup splash is not open'
      )
    }
  })
  router.register('e2e.activateNotification', params => {
    activateElectronNotification(
      { title: '', body: '', url: stringParam(params, 'url') },
      desktopServices
    )
  })
  router.register('e2e.focusMainWindow', async () => {
    const activation = () =>
      process.platform === 'darwin'
        ? { active: app.isActive(), hidden: app.isHidden(), dockVisible: app.dock?.isVisible() }
        : null
    const before = activation()
    await e2eHost.focusMainWindow()
    const afterPresentation = activation()
    const target = requiredWindow(window)
    if (target.isMinimized()) target.restore()
    target.show()
    try {
      await focusE2EWindow(target, () => {
        app.focus({ steal: true })
        target.focus()
        const primaryContents = e2eHost.captureTarget('main')
        if (primaryContents && !primaryContents.isDestroyed()) primaryContents.focus()
      })
    } catch (error) {
      const destroyed = target.isDestroyed()
      console.error('[desktop-e2e-window-focus-failed]', {
        windowLabel: 'main',
        pid: process.pid,
        executable: app.getPath('exe'),
        appPath: app.getAppPath(),
        windowId: destroyed ? null : target.id,
        destroyed,
        visible: !destroyed && target.isVisible(),
        minimized: !destroyed && target.isMinimized(),
        focusable: !destroyed && target.isFocusable(),
        focused: !destroyed && target.isFocused(),
        focusedWindowId: BrowserWindow.getFocusedWindow()?.id ?? null,
        primaryContentsFocused: e2eHost.captureTarget('main')?.isFocused() ?? null,
        windows: BrowserWindow.getAllWindows().map(window => ({
          id: window.id,
          parentId: window.getParentWindow()?.id ?? null,
          focused: window.isFocused(),
          visible: window.isVisible(),
          modal: window.isModal(),
        })),
        appActivation: { before, afterPresentation, afterTimeout: activation() },
      })
      throw error
    }
  })
  router.register('e2e.focusWindow', params => {
    e2eHost.focusWindow(optionalStringParam(params, 'windowLabel') ?? 'main')
  })
  router.register('e2e.blurMainWindow', async () => {
    const target = requiredWindow(window)
    try {
      await blurE2EWindow(target, () => target.blur())
    } catch (error) {
      const destroyed = target.isDestroyed()
      console.error('[desktop-e2e-window-blur-failed]', {
        windowLabel: 'main',
        pid: process.pid,
        windowId: destroyed ? null : target.id,
        destroyed,
        visible: !destroyed && target.isVisible(),
        focused: !destroyed && target.isFocused(),
      })
      throw error
    }
  })
  router.register('e2e.insertText', params => {
    const label = optionalStringParam(params, 'windowLabel') ?? 'main'
    const contents = e2eHost.captureTarget(label)
    if (!contents) {
      throw new HostCapabilityError('e2e_view_unavailable', 'Verification view is unavailable')
    }
    return sendE2EText(
      contents,
      stringParam(params, 'text'),
      () => (label === 'main' ? e2eHost.focusMainWindow() : e2eHost.focusWindow(label)),
      process.env
    )
  })
  router.register('e2e.pressKey', params => {
    const label = optionalStringParam(params, 'windowLabel') ?? 'main'
    const phase = optionalStringParam(params, 'phase') ?? 'press'
    if (!['press', 'down', 'up'].includes(phase)) {
      throw new HostCapabilityError('e2e_invalid_key_phase', 'Unsupported verification key phase')
    }
    const windowContents = e2eHost.captureTarget(label)
    if (!windowContents) {
      throw new HostCapabilityError('e2e_view_unavailable', 'Verification view is unavailable')
    }
    const browserLabel = optionalStringParam(params, 'browserLabel')
    let contents = windowContents
    if (browserLabel) {
      const guestId = browser.guestIdentity(browserLabel)
      const guest = guestId === null ? null : webContents.fromId(guestId)
      if (!guest || guest.hostWebContents?.id !== windowContents.id) {
        throw new HostCapabilityError('e2e_view_unavailable', 'Verification browser is unavailable')
      }
      contents = guest
    }
    return sendE2EKey(
      contents,
      stringParam(params, 'key'),
      () => (label === 'main' ? e2eHost.focusMainWindow() : e2eHost.focusWindow(label)),
      process.env,
      phase as E2EKeyPhase,
      booleanParam(params, 'focus') ?? true
    )
  })
  router.register('e2e.getProcessSnapshot', () => getElectronProcessSnapshot())
  router.register('e2e.computerUsePanel', async params => {
    assertE2EEnabled('Computer use panel controls')
    const { verifyComputerUsePanel } = await import('./computer-use-panel-verification.js')
    const action = stringParam(params, 'action')
    return verifyComputerUsePanel(
      requiredWindow(window),
      e2eHost.computerUsePanelWindow(
        action === 'inspect-guide' || action === 'close-guide' || action === 'select-guide-step'
          ? 'guide'
          : 'preview'
      ),
      action
    )
  })
  router.register('e2e.getProcessExplorerWindowSnapshot', () => {
    assertE2EEnabled('Process Explorer test controls')
    return e2eHost.processExplorerWindowSnapshot()
  })
  router.register('e2e.setProcessExplorerWindowSize', params => {
    assertE2EEnabled('Process Explorer test controls')
    e2eHost.setProcessExplorerWindowSize(
      numberParam(params, 'width'),
      numberParam(params, 'height')
    )
  })
  router.register('e2e.closeProcessExplorerWindow', () => {
    assertE2EEnabled('Process Explorer test controls')
    e2eHost.closeProcessExplorerWindow()
  })
  router.register('e2e.setProcessExplorerWindowHidden', params => {
    assertE2EEnabled('Process Explorer test controls')
    e2eHost.setProcessExplorerWindowHidden(booleanParam(params, 'hidden') ?? true)
  })
  router.register('e2e.spawnProcessExplorerFixture', () => {
    assertE2EEnabled('Process Explorer test controls')
    return e2eHost.spawnProcessExplorerFixture()
  })
  router.register('e2e.stopProcessExplorerFixture', () => {
    assertE2EEnabled('Process Explorer test controls')
    return e2eHost.stopProcessExplorerFixture()
  })
  router.register('e2e.setReducedMotion', async params => {
    const contents = e2eHost.captureTarget('main')
    if (!contents || contents.isDestroyed()) {
      throw new HostCapabilityError('e2e_view_unavailable', 'Primary DSH view is unavailable')
    }
    await setReducedMotion(contents, stringParam(params, 'preference'))
    return null
  })
  router.register('e2e.getRendererHeapUsage', async () => {
    const contents = e2eHost.captureTarget('main')
    if (!contents || contents.isDestroyed()) {
      throw new HostCapabilityError('e2e_view_unavailable', 'Primary DSH view is unavailable')
    }
    return withDebuggerSession(contents, async debugSession => {
      await debugSession.sendCommand('HeapProfiler.collectGarbage')
      return await debugSession.sendCommand('Runtime.getHeapUsage')
    })
  })
  router.register('e2e.getRuntimeDiagnostics', () => e2eHost.runtimeDiagnostics())
  router.register('e2e.getClipboardText', () => clipboard.readText())
  router.register('e2e.getWindowFocusSnapshot', () => {
    const target = requiredWindow(window)
    const popout = e2eHost.popoutWindowSnapshot()
    return {
      mainFocused: target.isFocused(),
      mainVisible: target.isVisible(),
      popoutExists: popout.exists,
      popoutFocused: popout.focused,
      popoutVisible: popout.visible,
      popoutBounds: popout.bounds,
      popoutWindowId: popout.windowId,
      popoutWebContentsId: popout.webContentsId,
      workspaceWindows: e2eHost.workspaceWindowSnapshots(),
    }
  })
  router.register('e2e.setMainWindowSize', params => {
    return setE2EWindowSize(
      requiredWindow(window),
      requiredIntegerParam(params, 'width'),
      requiredIntegerParam(params, 'height'),
      params.maximized === undefined ? false : requiredBooleanParam(params, 'maximized')
    )
  })
  // Windows restores precision-touchpad input only while the native window
  // keeps Chromium's default visibility lifecycle; see window-background-policy.
  router.register('e2e.getWindowBackgroundPolicy', params => {
    const target = requiredWindow(window)
    const browserLabel = optionalStringParam(params, 'browserLabel')
    return {
      platform: process.platform,
      backgroundThrottling: browserLabel
        ? browser.backgroundThrottling(browserLabel)
        : target.webContents.getBackgroundThrottling(),
      backgroundTimerThrottlingDisabled: app.commandLine.hasSwitch(
        BACKGROUND_TIMER_THROTTLING_SWITCH
      ),
    }
  })
  router.register('e2e.verifyEmbeddedBrowserDetachedInspector', params =>
    browser.verifyDetachedInspector(optionalStringParam(params, 'label') ?? 'workspace-browser')
  )
  // Titlebar commands name the window they came from. A missing label keeps the
  // main-window default for plugins; an unknown one fails instead of falling
  // back, so a stale window can never close or hide the main window.
  const callerWindow = (params: Record<string, unknown>) => {
    const label = optionalStringParam(params, 'windowLabel')
    return requiredWindow(
      label === undefined || label === 'main' ? window : () => e2eHost.labeledWindow(label)
    )
  }
  router.register('window.getState', params => {
    const target = callerWindow(params)
    return {
      platform: process.platform,
      visible: target.isVisible(),
      minimized: target.isMinimized(),
      maximized: target.isMaximized(),
      fullScreen: target.isFullScreen(),
      focused: target.isFocused(),
      bounds: target.getBounds(),
      normalBounds: target.getNormalBounds(),
      dockVisible: e2eHost.dockVisible(),
    }
  })
  router.register('window.closeToTray', () => e2eHost.closeToTray())
  router.register('window.cancelCloseToTray', () => e2eHost.cancelCloseToTray())
  router.register('tray.setState', params => e2eHost.traySetState(trayMenuStateParam(params)))
  router.register('e2e.getStartupSplashSnapshot', () => e2eHost.startupSplashSnapshot())
  router.register('e2e.inspectStartupSplash', () => {
    assertE2EEnabled('Startup splash inspection')
    return e2eHost.startupSplashInspect()
  })
  router.register('e2e.clickStartupSplash', params => {
    assertE2EEnabled('Startup splash actions')
    const testId = stringParam(params, 'testId')
    if (
      ![
        'startup-timeout-copy-button',
        'startup-timeout-open-logs-button',
        'startup-copy-diagnostics-button',
        'startup-open-logs-button',
      ].includes(testId)
    ) {
      throw new HostCapabilityError('invalid_params', 'Unsupported startup splash action')
    }
    return e2eHost.startupSplashClick(testId)
  })
  router.register('e2e.setStartupSplashSize', params =>
    e2eHost.startupSplashSize(
      requiredIntegerParam(params, 'width'),
      requiredIntegerParam(params, 'height')
    )
  )
  router.register('e2e.setStartupLogPath', params => {
    assertE2EEnabled('Startup log directory failure fixture')
    return e2eHost.startupLogPath(nullableStringParam(params, 'path') ?? null)
  })
  router.register('e2e.getTraySnapshot', () => e2eHost.traySnapshot())
  router.register('e2e.hideMainWindow', () => e2eHost.hideMainWindow())
  router.register('e2e.activateTray', params => e2eHost.trayActivate(trayActivationParam(params)))
  router.register('window.openWorkspace', params =>
    e2eHost.openWorkspace({
      label: stringParam(params, 'label'),
      route: stringParam(params, 'route'),
      title: stringParam(params, 'title'),
    })
  )
  router.register('window.dismissPopout', () => e2eHost.dismissPopout())
  router.register('window.openPopoutTaskInMain', params =>
    e2eHost.openPopoutTaskInMain(stringParam(params, 'taskAddressId'))
  )
  router.register('window.setPopoutMode', params => {
    const mode = stringParam(params, 'mode')
    if (mode !== 'composer' && mode !== 'menu' && mode !== 'conversation') {
      invalidParam('mode')
    }
    e2eHost.setPopoutMode(mode)
  })
  router.register('window.showPopout', () => e2eHost.showPopout())
  router.register('window.showMain', () => e2eHost.showMain())
  router.register('window.closeWorkspace', params =>
    e2eHost.closeWorkspace(stringParam(params, 'label'))
  )
  router.register('window.minimize', params => callerWindow(params).minimize())
  router.register('window.toggleMaximize', params => {
    const target = callerWindow(params)
    if (target.isMaximized()) target.unmaximize()
    else target.maximize()
  })
  router.register('window.close', params => callerWindow(params).close())
  const avatarThemes = new AvatarThemeStore(app.getPath('userData'))
  router.register('avatarThemes.list', () => avatarThemes.list())
  router.register('avatarThemes.read', params => avatarThemes.read(stringParam(params, 'name')))
  router.register('avatarThemes.save', params =>
    avatarThemes.save(
      stringParam(params, 'name'),
      stringParam(params, 'image'),
      params.overwrite === true,
      params.clips,
      params.monochrome === true
    )
  )
  router.register('avatarThemes.remove', params => avatarThemes.remove(stringParam(params, 'name')))
  router.register('dialog.open', params => {
    const override = e2eOpenDialogOverride()
    return override ?? dialog.showOpenDialog(requiredWindow(window), openDialogOptions(params))
  })
  router.register('dialog.save', params => {
    const override = e2eSaveDialogOverride()
    return override ?? dialog.showSaveDialog(requiredWindow(window), saveDialogOptions(params))
  })
  router.register('dialog.message', params =>
    dialog.showMessageBox(requiredWindow(window), messageBoxOptions(params))
  )
  const mcpAppDocuments = new McpAppDocuments()
  let mcpDiscoveryFault: McpDiscoveryNetworkFault | undefined
  protocol.handle(MCP_APP_SCHEME, request => mcpAppDocuments.respond(request))
  app.once('will-quit', () => {
    protocol.unhandle(MCP_APP_SCHEME)
    mcpAppDocuments.dispose()
    mcpDiscoveryFault?.configure(false)
  })
  router.register('mcpApps.releaseDocument', params => {
    mcpAppDocuments.release(stringParam(params, 'id'))
    return {}
  })
  const mcpAppSessions = new McpAppSessions(
    payload => {
      if (!desktopServices.requestMcpApp) throw new Error('Desktop runtime is unavailable')
      return desktopServices.requestMcpApp(payload)
    },
    payload => (payload.target ? null : (desktopServices.executorPid?.() ?? null))
  )
  desktopServices.registerMcpAppCleanup?.(() => mcpAppSessions.dispose())
  router.register('mcpApps.createDocument', async params => {
    const document = await mcpAppDocuments.create(
      stringParam(params, 'html'),
      objectParam(params, 'metadata')
    )
    mcpAppSessions.attach(stringParam(params, 'sessionId'), () =>
      mcpAppDocuments.release(document.id)
    )
    return document
  })
  router.register('mcpApps.retainSession', params => {
    const owner = e2eHost.captureTarget(stringParam(params, 'windowLabel'))
    if (!owner || owner.isDestroyed()) throw new Error('MCP App owner is unavailable')
    return mcpAppSessions.retain(
      stringParam(params, 'sessionId'),
      {
        target: params.target,
        address: objectParam(params, 'address'),
        callId: stringParam(params, 'callId'),
        ...(typeof params.turnId === 'string' ? { turnId: params.turnId } : {}),
      },
      owner
    )
  })
  router.register('mcpApps.releaseSession', params =>
    mcpAppSessions.release(stringParam(params, 'sessionId'))
  )
  router.register('mcpApps.saveFile', async params => {
    if (typeof params.data !== 'string') throw new Error('Missing MCP App download data')
    const data = params.data
    if (data.length > 28 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      throw new Error('Invalid or oversized MCP App download')
    }
    const result =
      e2eSaveDialogOverride() ??
      (await dialog.showSaveDialog(requiredWindow(window), {
        defaultPath: basename(stringParam(params, 'name')),
      }))
    if (result.canceled || !result.filePath) return { isError: true }
    await writeFile(result.filePath, Buffer.from(data, 'base64'))
    return {}
  })
  router.register('e2e.mcpAppDiscoveryFault', params => {
    assertE2EEnabled('MCP App discovery network fault')
    if (typeof params.enabled !== 'boolean') throw new Error('Expected enabled boolean')
    const contents = e2eHost.captureTarget('main')
    if (!contents) throw new Error('MCP App host is unavailable')
    mcpDiscoveryFault ??= new McpDiscoveryNetworkFault(contents.session)
    return mcpDiscoveryFault.configure(params.enabled)
  })
  router.register('e2e.projectWorkbenchFrame', params => {
    assertE2EEnabled('Project workbench controls')
    return controlProjectWorkbenchFrame(
      e2eHost.captureTarget(optionalStringParam(params, 'windowLabel') ?? 'main'),
      params
    )
  })
  router.register('e2e.inlineVisualizationFrame', params =>
    controlInlineVisualizationFrame(
      e2eHost.captureTarget(optionalStringParam(params, 'windowLabel') ?? 'main'),
      params
    )
  )
  router.register('e2e.mcpAppFrame', async params => {
    assertE2EEnabled('MCP App frame controls')
    const url = stringParam(params, 'url')
    if (params.action === 'disconnect-session') {
      e2eHost.disconnectMcpAppSession?.(stringParam(params, 'sessionId'))
      return {}
    }
    if (params.action === 'sessions') return mcpAppSessions.ids()
    if (params.action === 'document-status') {
      return mcpAppDocuments.respond(new Request(url)).status
    }
    if (!mcpAppDocuments.owns(url)) throw new Error('Unknown MCP App document')
    return controlInlineVisualizationFrame(e2eHost.captureTarget('main'), params)
  })
  router.register('filesystem.stat', async params => {
    const path = stringParam(params, 'path')
    const metadata = await stat(path)
    return {
      path,
      isDirectory: metadata.isDirectory(),
      isFile: metadata.isFile(),
      size: metadata.size,
    }
  })
  router.register('filesystem.inspectPaths', params =>
    inspectWorkspacePaths(stringArrayParam(params, 'paths') ?? [])
  )
  router.register('filesystem.readFileChunk', params =>
    readLocalFileChunk(
      stringParam(params, 'path'),
      requiredIntegerParam(params, 'offset'),
      requiredIntegerParam(params, 'length')
    )
  )
  router.register('notification.isSupported', () => Notification.isSupported())
  router.register('notification.openSettings', async () => {
    const url =
      process.platform === 'darwin'
        ? 'x-apple.systempreferences:com.apple.preference.notifications'
        : process.platform === 'win32'
          ? 'ms-settings:notifications'
          : null
    if (!url) return { supported: false }
    await shell.openExternal(url)
    return { supported: true }
  })
  router.register('notification.show', params => {
    if (!Notification.isSupported()) {
      throw new HostCapabilityError(
        'notification_unavailable',
        'Desktop notifications are unavailable'
      )
    }
    const title = stringParam(params, 'title')
    const body = stringParam(params, 'body')
    showElectronNotification(
      {
        title,
        body,
        url: optionalStringParam(params, 'url')?.trim() || undefined,
        taskAddressId: optionalStringParam(params, 'taskAddressId')?.trim() || undefined,
        ...(params.reply && typeof params.reply === 'object' && !Array.isArray(params.reply)
          ? {
              reply: {
                interactionId: stringParam(
                  params.reply as Record<string, unknown>,
                  'interactionId'
                ),
                accountKey: stringParam(params.reply as Record<string, unknown>, 'accountKey'),
                placeholder: stringParam(params.reply as Record<string, unknown>, 'placeholder'),
              },
            }
          : {}),
      },
      desktopServices
    )
  })
  registerNotificationReplyE2E(router, () =>
    desktopServices.events.publish('notification-reply', {})
  )
  router.register('notification.pendingReplies', params =>
    pendingNotificationReplies(stringParam(params, 'accountKey'))
  )
  router.register('notification.acknowledgeReply', params =>
    acknowledgeNotificationReply(stringParam(params, 'id'), stringParam(params, 'accountKey'))
  )
  router.register('workbench.service', (params, context) => {
    if (context.principal !== WEWORK_APP_PRINCIPAL)
      throw new HostCapabilityError('capability_denied', 'Expected workbench owner')
    return handleWorkbenchService(params)
  })
  router.register('preferences.get', async params => {
    const snapshot = await preferences.readSnapshot()
    if (params.requireReadable === true && !snapshot.readable)
      throw new HostCapabilityError(
        'preferences_unreadable',
        'Application preferences are unreadable'
      )
    if (
      params.restoreCloudLogin === true &&
      snapshot.readable &&
      preferences instanceof DevelopmentPreferencesStore
    ) {
      return preferences.restoreLogin(snapshot.preferences)
    }
    return snapshot.preferences
  })
  const updatePreferences = async (
    preferencePatch: Record<string, unknown>,
    expectedTelemetryConsentRevision?: number
  ) => {
    return publishPreferences(
      desktopServices.updatePreferences
        ? desktopServices.updatePreferences(preferencePatch, expectedTelemetryConsentRevision)
        : preferences.update(preferencePatch, expectedTelemetryConsentRevision),
      enabled => e2eHost.setSystemSleepEnabled(enabled),
      (type, payload) => desktopServices.events.publish(type, payload)
    )
  }
  router.register('preferences.update', params => {
    const patch = params.patch
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      invalidParam('patch')
    }
    const expected = params.expectedTelemetryConsentRevision
    if (
      expected !== undefined &&
      (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0)
    ) {
      invalidParam('expectedTelemetryConsentRevision')
    }
    return updatePreferences(patch as Record<string, unknown>, expected as number | undefined)
  })
  router.register('runtime.changeWorkbenchMode', async (params, context) => {
    const mode = stringParam(params, 'mode')
    if (mode !== 'focus' && mode !== 'developer') invalidParam('mode')
    const previousMode = (await preferences.read()).workbenchMode
    const updated = await updatePreferences({ workbenchMode: mode })
    if (previousMode !== mode) {
      context.deferUntilResponseSent(e2eHost.scheduleCoreDshRestart)
    }
    return updated
  })
  router.register('runtime.submitTaskInput', (params, context) => {
    const method = rawStringParam(params, 'method')
    if (context.principal !== WEWORK_APP_PRINCIPAL || !isTaskInputMethod(method)) {
      throw new HostCapabilityError('capability_denied', 'Expected a desktop task input')
    }
    if (!desktopServices.submitTaskInput) {
      throw new HostCapabilityError('runtime_not_ready', 'Local execution is unavailable')
    }
    return desktopServices.submitTaskInput(method, recordParam(params, 'params'))
  })
  router.register('weworkSync.accountScope', params => {
    if (!desktopServices.weworkSyncAccountScope) {
      throw new HostCapabilityError(
        'capability_unavailable',
        'Wework cloud synchronization is unavailable'
      )
    }
    return desktopServices.weworkSyncAccountScope(optionalStringParam(params, 'apiBaseUrl'))
  })
  router.register('weworkSync.createPersonalTask', params => {
    if (!desktopServices.weworkSyncCreatePersonalTask) {
      throw new HostCapabilityError(
        'capability_unavailable',
        'Wework cloud synchronization is unavailable'
      )
    }
    return desktopServices.weworkSyncCreatePersonalTask(recordParam(params, 'createParams'))
  })
  router.register('weworkSync.respondToPersonalApproval', params => {
    if (!desktopServices.weworkSyncRespondToPersonalApproval) {
      throw new HostCapabilityError(
        'capability_unavailable',
        'Wework cloud synchronization is unavailable'
      )
    }
    return desktopServices.weworkSyncRespondToPersonalApproval({
      taskId: stringParam(params, 'taskId'),
      requestUserInputResponse: recordParam(params, 'requestUserInputResponse'),
    })
  })
  router.register('weworkSync.sendPersonalMessage', params => {
    if (!desktopServices.weworkSyncSendPersonalMessage) {
      throw new HostCapabilityError(
        'capability_unavailable',
        'Wework cloud synchronization is unavailable'
      )
    }
    return desktopServices.weworkSyncSendPersonalMessage(recordParam(params, 'sendParams'))
  })
  router.register('weworkSync.readPortableFeed', params => {
    if (!desktopServices.weworkSyncReadPortableFeed) {
      throw new HostCapabilityError(
        'capability_unavailable',
        'Wework cloud synchronization is unavailable'
      )
    }
    return desktopServices.weworkSyncReadPortableFeed(
      stringParam(params, 'accountScope'),
      recordParam(params, 'query')
    )
  })
  router.register('weworkSync.request', params => {
    if (!desktopServices.weworkSyncRequest) {
      throw new HostCapabilityError(
        'capability_unavailable',
        'Wework cloud synchronization is unavailable'
      )
    }
    const method = optionalStringParam(params, 'method') ?? 'GET'
    if (!['GET', 'POST', 'PUT'].includes(method)) invalidParam('method')
    const file = Object.hasOwn(params, 'file') ? recordParam(params, 'file') : null
    return desktopServices.weworkSyncRequest({
      apiBaseUrl: stringParam(params, 'apiBaseUrl'),
      accountScope: stringParam(params, 'accountScope'),
      path: stringParam(params, 'path'),
      method: method as 'GET' | 'POST' | 'PUT',
      ...(Object.hasOwn(params, 'body') ? { body: params.body } : {}),
      ...(Object.hasOwn(params, 'downloadPath')
        ? { downloadPath: stringParam(params, 'downloadPath') }
        : {}),
      ...(Object.hasOwn(params, 'downloadSizeBytes')
        ? { downloadSizeBytes: requiredIntegerParam(params, 'downloadSizeBytes') }
        : {}),
      ...(file
        ? {
            file: {
              path: stringParam(file, 'path'),
              name: stringParam(file, 'name'),
              contentType: stringParam(file, 'contentType'),
            },
          }
        : {}),
    })
  })
  registerRendererStorageCapabilities(router, rendererStorage, desktopServices.syncLocalModels)
  router.register('discovery.updateHistory', params =>
    updateDiscoveryHistory(
      app.getPath('userData'),
      stringParam(params, 'scope'),
      stringParam(params, 'id'),
      stringParam(params, 'source'),
      requiredBooleanParam(params, 'dismiss')
    )
  )
  router.register('pluginCatalog.readOpenAi', () => desktopServices.openAiCatalog.read())
  router.register('pluginCatalog.writeOpenAi', params =>
    desktopServices.openAiCatalog.write(stringParam(params, 'snapshot'))
  )
  router.register('pluginCatalog.clearOpenAi', () => desktopServices.openAiCatalog.clear())
  router.register('rendererHealth.getState', () => rendererHealth())
  registerCoreDshPluginCapabilities(router, desktopServices)
  registerPluginDevelopmentCapabilities(router, desktopServices)
  router.register('runtime.restartCoreDsh', (_params, context) => {
    context.deferUntilResponseSent(e2eHost.scheduleCoreDshRestart)
    return { scheduled: true }
  })
  router.register('shell.openExternal', async params => {
    const url = new URL(stringParam(params, 'url'))
    if (url.protocol === 'wework:') {
      desktopServices.openScheme(url.toString())
      return
    }
    if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) {
      throw new HostCapabilityError(
        'invalid_external_url',
        `External URL protocol is not allowed: ${url.protocol}`
      )
    }
    await shell.openExternal(url.toString())
  })
  router.register('shell.openPath', async params => {
    const path = stringParam(params, 'path')
    try {
      await stat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HostCapabilityError(
          'workspace_path_not_found',
          `Workspace target not found: ${path}`,
          {
            path,
          }
        )
      }
      throw error
    }
    const error = await shell.openPath(path)
    if (error) throw new HostCapabilityError('open_path_failed', error)
  })
  router.register('shell.showItemInFolder', params =>
    shell.showItemInFolder(stringParam(params, 'path'))
  )
  router.register('workspace.listOpeners', params =>
    listLocalWorkspaceOpeners(app.getPath('userData'), loadWorkspaceOpenerIcon, {
      refreshWindowsShortcuts: booleanParam(params, 'refreshWindowsShortcuts') ?? false,
    })
  )
  registerWorkspaceFileActions(router, () => requiredWindow(window))
  router.register('workspace.listFileOpeners', params =>
    listMacFileOpeners(stringParam(params, 'path'), booleanParam(params, 'includeIcons') ?? false)
  )
  router.register('workspace.getDefaultFileOpenerIcon', params =>
    getDefaultMacFileOpenerIcon(stringParam(params, 'path'))
  )
  router.register('workspace.openFileWithApplication', async params => {
    const path = stringParam(params, 'path')
    const applicationPath = stringParam(params, 'applicationPath')
    try {
      await openMacFileWithApplication(path, applicationPath)
    } catch (error) {
      throw workspaceOpenerFailure('open_file', applicationPath, path, error)
    }
  })
  router.register('workspace.openFile', async params => {
    const opener = stringParam(params, 'opener')
    const path = stringParam(params, 'path')
    try {
      await openFileInWorkspaceApp(opener, path, {
        open: (nextOpener, nextPath) =>
          openLocalWorkspace(nextOpener, nextPath, app.getPath('userData')),
        reveal: target => shell.showItemInFolder(target),
      })
    } catch (error) {
      throw workspaceOpenerFailure('open_file', opener, path, error)
    }
  })
  router.register(
    'workspace.takePendingOpenRequests',
    () => desktopServices.takePendingWorkspaceOpenRequests?.() ?? []
  )
  router.register('workspace.open', async params => {
    const opener = stringParam(params, 'opener')
    const path = stringParam(params, 'path')
    let metadata
    try {
      metadata = await stat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HostCapabilityError(
          'workspace_path_not_found',
          `Workspace target not found: ${path}`,
          { path }
        )
      }
      throw error
    }
    if (!metadata.isDirectory()) {
      throw new HostCapabilityError(
        'workspace_path_not_directory',
        'Workspace path is not a directory'
      )
    }
    if (opener === 'file-manager') {
      const error = await shell.openPath(path)
      if (error) throw new HostCapabilityError('open_path_failed', error)
      return
    }
    try {
      await openLocalWorkspace(opener, path, app.getPath('userData'))
    } catch (error) {
      throw workspaceOpenerFailure('open_workspace', opener, path, error)
    }
  })
  router.register('workspace.pickOpener', async () => {
    if (process.platform !== 'win32') return null
    const result = await dialog.showOpenDialog(requiredWindow(window), {
      properties: ['openFile'],
      filters: [{ name: 'Executable', extensions: ['exe', 'cmd', 'bat', 'com'] }],
    })
    const executablePath = result.canceled ? null : (result.filePaths[0] ?? null)
    if (!executablePath) return null
    await saveCustomWorkspaceOpener(app.getPath('userData'), executablePath)
    return executablePath
  })
  router.register('smartApps.list', params =>
    requiredSmartApps(smartApps).list(optionalStringParam(params, 'installationId'))
  )
  router.register('smartApps.listSummaries', () => requiredSmartApps(smartApps).listSummaries())
  router.register('smartApps.createDirectory', params =>
    requiredSmartApps(smartApps).createDirectory({
      parentPath: rawStringParam(params, 'parentPath'),
      name: stringParam(params, 'name'),
      displayName: stringParam(params, 'displayName'),
      description: rawStringParam(params, 'description'),
      template: stringParam(params, 'template'),
    })
  )
  router.register('smartApps.linkDirectory', params =>
    requiredSmartApps(smartApps).linkDirectory(stringParam(params, 'directoryPath'))
  )
  router.register('smartApps.addPlugin', params =>
    requiredSmartApps(smartApps).addPlugin(
      stringParam(params, 'installationId'),
      stringParam(params, 'pluginSpec')
    )
  )
  router.register('smartApps.copyToDirectory', params =>
    requiredSmartApps(smartApps).copyToDirectory(stringParam(params, 'installationId'), {
      parentPath: stringParam(params, 'parentPath'),
      name: stringParam(params, 'name'),
      displayName: stringParam(params, 'displayName'),
    })
  )
  router.register('smartApps.preview', params =>
    requiredSmartApps(smartApps).preview(stringParam(params, 'archivePath'))
  )
  router.register('smartApps.download', params =>
    requiredSmartApps(smartApps).download({
      downloadUrl: stringParam(params, 'downloadUrl'),
      sha256: stringParam(params, 'sha256'),
      sizeBytes: requiredIntegerParam(params, 'sizeBytes'),
      smartAppId: requiredIntegerParam(params, 'smartAppId'),
      releaseId: requiredIntegerParam(params, 'releaseId'),
    })
  )
  router.register('smartApps.install', async params => {
    const observe = observeSmartAppInstall(process.env)
    observe?.('handler_received')
    try {
      return await requiredSmartApps(smartApps).install({
        archivePath: stringParam(params, 'archivePath'),
        createOnly: booleanParam(params, 'createOnly'),
        expectedSha256: stringParam(params, 'expectedSha256'),
        modelKey: nullableStringParam(params, 'modelKey'),
        smartAppId: nullableIntegerParam(params, 'smartAppId'),
        releaseId: nullableIntegerParam(params, 'releaseId'),
      })
    } finally {
      observe?.('handler_finished')
    }
  })
  router.register('smartApps.start', params =>
    requiredSmartApps(smartApps).start({
      installationId: stringParam(params, 'installationId'),
      startupId: optionalStringParam(params, 'startupId'),
      proxyToken: nullableStringParam(params, 'proxyToken'),
      additionalProxyTokens: stringArrayParam(params, 'additionalProxyTokens'),
      decisionToken: nullableStringParam(params, 'decisionToken'),
      modelBaseUrl: nullableStringParam(params, 'modelBaseUrl'),
      additionalModels: additionalModelRoutesParam(params, 'additionalModels'),
      contextBaseUrl: nullableStringParam(params, 'contextBaseUrl'),
      contextToken: nullableStringParam(params, 'contextToken'),
      decisionBaseUrl: nullableStringParam(params, 'decisionBaseUrl'),
      decisionProtocolVersion: nullableNumberParam(params, 'decisionProtocolVersion'),
    })
  )
  router.register('smartApps.startResult', params =>
    requiredSmartApps(smartApps).startResult(
      stringParam(params, 'installationId'),
      stringParam(params, 'startupId')
    )
  )
  router.register('smartApps.stop', params => {
    const mode = params.mode
    if (
      mode !== undefined &&
      mode !== 'explicit' &&
      mode !== 'unused' &&
      mode !== 'restart' &&
      mode !== 'edit'
    )
      invalidParam('mode')
    return requiredSmartApps(smartApps).stop(stringParam(params, 'installationId'), mode)
  })
  router.register('smartApps.update', params =>
    requiredSmartApps(smartApps).update(stringParam(params, 'installationId'), {
      modelKey: optionalStringParam(params, 'modelKey'),
      resident: booleanParam(params, 'resident'),
    })
  )
  router.register('smartApps.delete', params =>
    requiredSmartApps(smartApps).delete(
      stringParam(params, 'installationId'),
      booleanParam(params, 'deleteData') ?? false,
      params.expectedSha256 === undefined
        ? undefined
        : {
            sha256: stringParam(params, 'expectedSha256'),
            packagePath: stringParam(params, 'expectedPath'),
            source: stringParam(params, 'expectedSource'),
          }
    )
  )
  router.register('smartApps.export', params =>
    requiredSmartApps(smartApps).export(stringParam(params, 'installationId'))
  )
  router.register('smartApps.exportToDownloads', params =>
    requiredSmartApps(smartApps).exportToDownloads(stringParam(params, 'installationId'))
  )
  router.register('smartApps.inspectVerification', params =>
    requiredSmartApps(smartApps).inspectVerification(stringParam(params, 'installationId'))
  )
  router.register('smartApps.upload', params =>
    requiredSmartApps(smartApps).upload(
      stringParam(params, 'archivePath'),
      stringParam(params, 'uploadUrl')
    )
  )
  router.register('smartApps.verify', params =>
    requiredSmartApps(smartApps).verify(stringParam(params, 'installationId'))
  )
  router.register('systemDrag.complete', params =>
    e2eHost.completeSystemDragDrop(
      systemDragPayload(params),
      integerParam(params, 'presentationId')
    )
  )
  router.register('systemDrag.dismissPanel', params =>
    e2eHost.dismissSystemDragPanel(
      integerParam(params, 'presentationId') ?? null,
      integerParam(params, 'inputAt')
    )
  )
  router.register('systemDrag.getContext', () => e2eHost.getSystemDragContext())
  router.register('systemDrag.panelVisible', () => e2eHost.systemDragPanelVisible())
  let lastContextRequest = 0
  router.register('systemDrag.setContext', params => {
    // Compare the original selection times across windows, regardless of delivery order.
    const requestedAt = numberParam(params, 'requestedAt')
    if (
      requestedAt < lastContextRequest ||
      (requestedAt === lastContextRequest && booleanParam(params, 'recovery'))
    )
      return
    e2eHost.setSystemDragContext({
      conversationTitle: nullableStringParam(params, 'conversationTitle') ?? null,
    })
    lastContextRequest = requestedAt
  })
  router.register('systemDrag.showPanel', () => e2eHost.showSystemDragPanel())
  router.register('systemDrag.takePending', async (params, { principal }) => {
    const windowLabel = stringParam(params, 'windowLabel')
    // Activation publishes the target and drains its queue in one host call.
    if (params.conversationTitle !== undefined)
      await router.invoke(principal, 'systemDrag.setContext', params)
    return e2eHost.takePendingSystemDrops(windowLabel)
  })
  router.register('awayMode.get', () => e2eHost.getAwayMode())
  router.register('awayMode.set', params => {
    const key = stringParam(params, 'option')
    const option = awayModeOptions.find(name => name === key)
    if (!option) throw new Error('Invalid away mode option')
    return e2eHost.setAwayMode(option, requiredBooleanParam(params, 'enabled'))
  })
  router.register('systemSleep.setTaskActivity', async params => {
    const preferencesSnapshot = await preferences.read()
    e2eHost.setSystemSleepEnabled(preferencesSnapshot.preventSleepWhileTasksRunning !== false)
    e2eHost.setSystemSleepTaskActive(
      stringParam(params, 'source'),
      booleanParam(params, 'active') ?? false
    )
  })
  return router
}

export function registerRendererStorageCapabilities(
  router: HostCapabilityRouter,
  rendererStorage: RendererStorageStore,
  syncLocalModels?: () => Promise<void>
): void {
  router.register('rendererStorage.readRetirements', params =>
    rendererStorage.readRetirements(stringParam(params, 'scope'))
  )
  router.register('rendererStorage.acknowledgeRetirement', params =>
    rendererStorage.acknowledgeRetirement(
      stringParam(params, 'key'),
      stringParam(params, 'expected')
    )
  )
  router.register('rendererStorage.initialize', params =>
    rendererStorage.initialize(stringRecordParam(params, 'entries'))
  )
  router.register('rendererStorage.readValue', params =>
    rendererStorage.readValue(rawStringParam(params, 'key'))
  )
  router.register('rendererStorage.update', async params => {
    const clear = requiredBooleanParam(params, 'clear')
    const changes = nullableStringRecordParam(params, 'changes')
    await rendererStorage.update({ clear, changes })
    if (clear || Object.hasOwn(changes, LOCAL_PROXY_SETTINGS_STORAGE_KEY)) {
      void syncLocalModels?.().catch(() => {
        console.warn('[runtime] local model synchronization after proxy settings change failed')
      })
    }
    return { persisted: true }
  })
}

export function registerAppUpdateCapabilities(
  router: HostCapabilityRouter,
  appUpdates: AppUpdateController | undefined
): void {
  router.register('appUpdate.check', params =>
    requiredAppUpdates(appUpdates).check(updateChannelParam(params))
  )
  // A download outlives any single host request, and every host request is
  // bounded by a fixed timeout. Start the download and let callers follow
  // appUpdate.downloadProgress until it reports a terminal phase.
  router.register('appUpdate.download', params => {
    void requiredAppUpdates(appUpdates)
      .download(updateChannelParam(params), optionalStringParam(params, 'retryToken'))
      .catch(() => undefined)
    return null
  })
  router.register('appUpdate.downloadProgress', () =>
    requiredAppUpdates(appUpdates).downloadProgress()
  )
  router.register('appUpdate.install', (params, context) => {
    context.deferUntilResponseSent(
      requiredAppUpdates(appUpdates).createInstallAction(stringParam(params, 'version'))
    )
  })
  router.register(
    'appUpdate.previousRelease',
    () => requiredAppUpdates(appUpdates).previousRelease?.() ?? null
  )
  router.register('appUpdate.rollback', (params, context) => {
    const rollback = requiredAppUpdates(appUpdates).createRollbackAction
    if (!rollback) throw new Error('Release rollback is unavailable')
    context.deferUntilResponseSent(rollback.call(appUpdates, params.restoreConfirmed === true))
  })
}

export function registerDesktopServiceCapabilities(
  router: HostCapabilityRouter,
  services: ElectronDesktopServices,
  developer: {
    openLogDirectory: () => void | Promise<void>
    openDevTools: () => void | Promise<void>
    openProcessExplorer: () => void | Promise<void>
    setProcessExplorerAlwaysOnTop: (alwaysOnTop: boolean) => { alwaysOnTop: boolean }
  }
): void {
  router.register('applicationMenu.popup', params => {
    const menu = services.applicationMenu?.()
    if (!menu) throw new HostCapabilityError('menu_unavailable', 'Application menu is unavailable')
    menu.popup(optionalStringParam(params, 'windowLabel') ?? 'main')
  })
  router.register('applicationMenu.setCapabilities', params => {
    const label = stringParam(params, 'windowLabel')
    services.updateApplicationMenuCapabilities?.(label, capabilityStateParam(params))
  })
  router.register('applicationMenu.setLanguage', params => {
    services.updateApplicationMenuLanguage?.(stringParam(params, 'language'))
  })
  const testMenu = () => {
    assertE2EEnabled('Application menu test controls')
    const menu = services.applicationMenu?.()
    if (!menu) throw new HostCapabilityError('menu_unavailable', 'Application menu is unavailable')
    return menu
  }
  router.register('e2e.getApplicationMenuSnapshot', () => testMenu().snapshot())
  router.register('e2e.activateApplicationMenu', params =>
    testMenu().activateForTesting(
      stringParam(params, 'id'),
      optionalStringParam(params, 'windowLabel') ?? 'main'
    )
  )
  router.register('developer.openLogDirectory', () => developer.openLogDirectory())
  router.register('developer.openDevTools', () => developer.openDevTools())
  router.register('developer.openProcessExplorer', () => developer.openProcessExplorer())
  router.register('processExplorer.setAlwaysOnTop', params =>
    developer.setProcessExplorerAlwaysOnTop(booleanParam(params, 'alwaysOnTop') ?? false)
  )
  router.register('diagnostics.processSnapshot', async (options: ProcessSnapshotOptions = {}) => {
    if (options?.fresh !== undefined && typeof options.fresh !== 'boolean') invalidParam('fresh')
    const snapshotOptions = {
      waitForSystemProcesses: options?.waitForSystemProcesses !== false,
      ...(options?.fresh === undefined ? {} : { fresh: options.fresh }),
    }
    if (process.env.VITE_WEWORK_E2E !== 'true')
      return services.processExplorer.snapshot(snapshotOptions)
    const startedAt = Date.now()
    console.info('[process-explorer-host]', { stage: 'requested', startedAt })
    try {
      const snapshot = await services.processExplorer.snapshot(snapshotOptions)
      console.info('[process-explorer-host]', {
        stage: 'completed',
        startedAt,
        elapsedMs: Date.now() - startedAt,
        processCount: snapshot.processes.length,
        degraded: snapshot.degraded.map(item => item.code),
      })
      return snapshot
    } catch (error) {
      console.info('[process-explorer-host]', {
        stage: 'failed',
        startedAt,
        elapsedMs: Date.now() - startedAt,
        errorName: error instanceof Error ? error.name : typeof error,
      })
      throw error
    }
  })
  router.register('maintenance.cleanupTemporaryImages', () =>
    services.cleanupStaleTemporaryImages()
  )
  router.register('maintenance.getSystemPressure', () => systemPressureSnapshot())
  router.register('feedback.destination', () => services.feedback.channel.destination())
  router.register('feedback.lookup', params => {
    const request = recordParam(params, 'request')
    return services.feedback.channel.lookup(
      feedbackTarget(request),
      requiredStringValue(request.reportId, 'request.reportId')
    )
  })
  router.register('feedback.previewBundle', params =>
    services.feedback.preview(feedbackRequestParam(params))
  )
  router.register('feedback.confirmBundle', params =>
    services.feedback.confirm(feedbackDecisionParam(params))
  )
  router.register('feedback.submitBundle', params => {
    const request = recordParam(params, 'request')
    return services.feedback.submit(
      requiredStringValue(request.stagingId, 'request.stagingId'),
      requiredStringValue(request.title, 'request.title'),
      requiredStringValue(request.description, 'request.description'),
      feedbackTarget(request)
    )
  })
  router.register('feedback.discardBundle', params =>
    services.feedback.discard(feedbackDecisionParam(params))
  )
}

export function registerBrowserAnnotationCapabilities(
  router: HostCapabilityRouter,
  annotations: BrowserAnnotationController | undefined
): void {
  router.register('browser.annotation.start', params => {
    const controller = requiredBrowserAnnotations(annotations)
    const mode = stringParam(params, 'mode')
    if (mode !== 'quick' && mode !== 'batch') invalidParam('browser.annotation.start')
    const x = nullableNumberParam(params, 'x')
    const y = nullableNumberParam(params, 'y')
    if ((x == null) !== (y == null)) invalidParam('browser.annotation.start')
    controller.start(stringParam(params, 'label'), mode, x == null || y == null ? null : { x, y })
  })
  router.register('browser.annotation.stop', params =>
    requiredBrowserAnnotations(annotations).stop(stringParam(params, 'label'))
  )
  router.register('browser.annotation.clear', params =>
    requiredBrowserAnnotations(annotations).clear(
      stringParam(params, 'label'),
      booleanParam(params, 'allPages') === true
    )
  )
  router.register('browser.annotation.state', params =>
    requiredBrowserAnnotations(annotations).state(stringParam(params, 'label'))
  )
  router.register('browser.annotation.setOriginalView', params =>
    requiredBrowserAnnotations(annotations).setOriginalView(
      stringParam(params, 'label'),
      booleanParam(params, 'enabled') ?? false
    )
  )
}

export function createWorkbenchCapabilityRouter(
  browser: Pick<EmbeddedBrowserManager, 'capture' | 'has' | 'state'> | null,
  owner: string | null | (() => string | null)
): HostCapabilityRouter {
  const router = new HostCapabilityRouter()
  const resolveOwner = () => (typeof owner === 'function' ? owner() : owner)
  router.register('dshCapture.capabilities', () => {
    const label = resolveOwner()
    return {
      available: Boolean(browser && label && browser.has(label) && browser.state(label).visible),
    }
  })
  router.register('dshCapture.ownerRect', async params => {
    const label = resolveOwner()
    if (!browser || !owner || (label && !browser.has(label))) throw unavailableOwnerCapture()
    const before = label && browser.state(label)
    if (!label || !before || !before.visible) {
      throw new HostCapabilityError(
        'owner_view_hidden',
        'The Smart App view is not visible for capture'
      )
    }
    const rect = ownerCaptureRectParam(params)
    const dataUrl = await browser.capture(label, rect, {
      preferDebugger: true,
      debuggerFromSurface: true,
    })
    if (resolveOwner() !== label || !browser.has(label)) throw unavailableOwnerCapture()
    const after = browser.state(label)
    if (!after.visible || before.documentId !== after.documentId) throw unavailableOwnerCapture()
    return { dataUrl }
  })
  registerMicrophoneDiagnostics(router, readMacosMicrophoneChecks)
  router.grant(WEWORK_WORKBENCH_PRINCIPAL, [
    ...WORKBENCH_ONLY_CAPABILITIES,
    'deviceDiagnostics.microphone',
  ])
  return router
}

function unavailableOwnerCapture(): HostCapabilityError {
  return new HostCapabilityError(
    'capability_unavailable',
    'Smart App owner-view capture is unavailable in this environment'
  )
}

export function e2eSystemPressureOverride(environment: NodeJS.ProcessEnv = process.env) {
  if (
    environment.VITE_WEWORK_E2E !== 'true' ||
    !environment.WEWORK_E2E_CONTROL_URL?.trim() ||
    environment.WEWORK_E2E_SYSTEM_PRESSURE !== 'idle'
  ) {
    return null
  }
  return { cpuLoadRatio: 0.1, freeMemoryRatio: 0.5, userIdleSeconds: 60 }
}

export function enforceIdleSystemLoadLimits(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.WEWORK_IDLE_TASKS_CONSIDER_SYSTEM_LOAD?.trim().toLowerCase() !== 'false'
}

export async function systemPressureSnapshot(): Promise<{
  cpuLoadRatio: number
  freeMemoryRatio: number
  userIdleSeconds: number
  enforceSystemLoadLimits: boolean
}> {
  const override = e2eSystemPressureOverride()
  const enforceSystemLoadLimits = enforceIdleSystemLoadLimits()
  if (override) return { ...override, enforceSystemLoadLimits }
  const cpuBefore = cpuTimeSample()
  await new Promise(resolve => setTimeout(resolve, 100))
  const cpuAfter = cpuTimeSample()
  return {
    enforceSystemLoadLimits,
    cpuLoadRatio: cpuLoadRatioBetween(cpuBefore, cpuAfter),
    freeMemoryRatio: availableMemoryRatio(
      process.getSystemMemoryInfo(),
      process.platform,
      process.availableMemory()
    ),
    userIdleSeconds: powerMonitor.getSystemIdleTime(),
  }
}

export function registerCoreDshPluginCapabilities(
  router: HostCapabilityRouter,
  services: ElectronDesktopServices
): void {
  router.register('runtime.confirmRemoteTemporaryConnection', params => {
    const confirm = services.confirmRemoteTemporaryConnection
    if (!confirm)
      throw new HostCapabilityError('capability_unavailable', 'Native approval is unavailable')
    const name = stringParam(params, 'name')
    const version = stringParam(params, 'version')
    const sha256 = stringParam(params, 'sha256')
    const scope = stringParam(params, 'scope')
    if (!/^[a-f0-9]{64}$/.test(sha256)) return invalidParam('sha256')
    if (!/^(task|assistant):[^\r\n]+$/.test(scope)) return invalidParam('scope')
    return confirm(`${name}@${version} SHA-256 ${sha256} (${scope})`)
  })
  router.register('runtime.listCoreDshPlugins', () =>
    requiredCoreDshPluginService(services).listCoreDshPlugins()
  )
  router.register('runtime.approveTemporaryConnection', params => {
    if (!services.approveTemporaryConnection)
      throw new HostCapabilityError(
        'capability_unavailable',
        'Temporary connections are unavailable'
      )
    return services.approveTemporaryConnection(
      stringParam(params, 'source'),
      stringParam(params, 'scope'),
      stringParam(params, 'account')
    )
  })
  router.register('runtime.temporaryConnectionApproval', params => {
    if (!services.temporaryConnectionApproval)
      throw new HostCapabilityError(
        'capability_unavailable',
        'Temporary connections are unavailable'
      )
    const action = stringParam(params, 'action')
    const scope = stringParam(params, 'scope')
    const account = stringParam(params, 'account')
    if (action === 'list') return services.temporaryConnectionApproval(action, scope, account)
    if (action !== 'restore' && action !== 'revoke') return invalidParam('action')
    return services.temporaryConnectionApproval(
      action,
      scope,
      account,
      stringParam(params, 'sha256')
    )
  })
  router.register('runtime.installCoreDshPlugin', params =>
    requiredCoreDshPluginService(services).installCoreDshPlugin(stringParam(params, 'spec'))
  )
  router.register('runtime.updateCoreDshPlugin', params =>
    requiredCoreDshPluginService(services).updateCoreDshPlugin(stringParam(params, 'name'))
  )
  router.register('runtime.setCoreDshPluginEnabled', params =>
    requiredCoreDshPluginService(services).setCoreDshPluginEnabled(
      stringParam(params, 'name'),
      requiredBooleanParam(params, 'enabled')
    )
  )
  router.register('runtime.uninstallCoreDshPlugin', params =>
    requiredCoreDshPluginService(services).uninstallCoreDshPlugin(stringParam(params, 'name'))
  )
}

export function registerPluginDevelopmentCapabilities(
  router: HostCapabilityRouter,
  services: ElectronDesktopServices
): void {
  router.register('pluginDevelopment.classify', params =>
    requiredPluginDevelopmentService(services).classify(stringParam(params, 'sourceRoot'))
  )
  router.register('pluginDevelopment.initialize', params =>
    requiredPluginDevelopmentService(services).initialize(stringParam(params, 'sourceRoot'))
  )
  router.register('pluginDevelopment.list', () => requiredPluginDevelopmentService(services).list())
  router.register('pluginDevelopment.observe', params =>
    requiredPluginDevelopmentService(services).observe(
      optionalStringParam(params, 'sourceRoot') ?? null
    )
  )
  router.register('pluginDevelopment.validate', params =>
    requiredPluginDevelopmentService(services).validate(stringParam(params, 'sourceRoot'))
  )
  router.register('pluginDevelopment.start', params =>
    requiredPluginDevelopmentService(services).start(stringParam(params, 'sourceRoot'))
  )
  router.register('pluginDevelopment.focus', () =>
    requiredPluginDevelopmentService(services).focus()
  )
  router.register('pluginDevelopment.restartCoreDsh', () =>
    requiredPluginDevelopmentService(services).restartCoreDsh()
  )
  router.register('pluginDevelopment.openDevTools', () =>
    requiredPluginDevelopmentService(services).openDevTools()
  )
  router.register('pluginDevelopment.openLogDirectory', () =>
    requiredPluginDevelopmentService(services).openLogDirectory()
  )
  router.register('pluginDevelopment.stop', () => requiredPluginDevelopmentService(services).stop())
  router.register('pluginDevelopment.deleteData', () =>
    requiredPluginDevelopmentService(services).deleteData()
  )
}

function feedbackTarget(request: Record<string, unknown>) {
  return {
    projectId: requiredStringValue(request.projectId, 'request.projectId'),
    destinationId: requiredStringValue(request.destinationId, 'request.destinationId'),
  }
}

function feedbackRequestParam(params: Record<string, unknown>): FeedbackExportRequest {
  const request = recordParam(params, 'request')
  const attachments = request.attachments
  if (!Array.isArray(attachments)) invalidParam('request.attachments')
  return {
    includeRuntimeLogs: requiredBooleanValue(
      request.includeRuntimeLogs,
      'request.includeRuntimeLogs'
    ),
    includeTaskInfo: requiredBooleanValue(request.includeTaskInfo, 'request.includeTaskInfo'),
    includeScreenshot: requiredBooleanValue(request.includeScreenshot, 'request.includeScreenshot'),
    includeSystemInfo: requiredBooleanValue(request.includeSystemInfo, 'request.includeSystemInfo'),
    note: typeof request.note === 'string' ? request.note : invalidParam('request.note'),
    taskContext: request.taskContext ?? null,
    composerDiagnostics: request.composerDiagnostics ?? null,
    conversationDiagnostics: request.conversationDiagnostics ?? null,
    ...(request.networkDiagnostics !== undefined
      ? { networkDiagnostics: request.networkDiagnostics ?? null }
      : {}),
    ...(request.runtimeErrorDiagnostics !== undefined
      ? { runtimeErrorDiagnostics: request.runtimeErrorDiagnostics ?? null }
      : {}),
    ...(request.remoteDeviceLogs !== undefined
      ? { remoteDeviceLogs: parseRemoteDeviceLogs(request.remoteDeviceLogs) }
      : {}),
    attachments: attachments.map((attachment, index) => {
      const record = objectValue(attachment, `request.attachments[${index}]`)
      return {
        name: requiredStringValue(record.name, `request.attachments[${index}].name`),
        mimeType: requiredStringValue(record.mimeType, `request.attachments[${index}].mimeType`),
        dataBase64: requiredStringValue(
          record.dataBase64,
          `request.attachments[${index}].dataBase64`
        ),
      }
    }),
  }
}

const MAX_REMOTE_LOG_BUNDLES = 4
const MAX_REMOTE_LOGS_PER_BUNDLE = 16
const MAX_REMOTE_METADATA_CHARS = 256
const MAX_REMOTE_WARNING_CHARS = 1024
const MAX_REMOTE_TOTAL_BYTES = 4 * 1024 * 1024

function boundedNullableString(value: unknown, field: string, maxChars: number): string | null {
  if (value == null) return null
  if (typeof value !== 'string') invalidParam(field)
  return value.length > maxChars ? `${value.slice(0, Math.max(0, maxChars - 1))}…` : value
}

function parseRemoteDeviceLogs(value: unknown): RemoteDeviceLogBundle[] | null {
  if (value == null) return null
  if (!Array.isArray(value) || value.length > MAX_REMOTE_LOG_BUNDLES) {
    invalidParam('request.remoteDeviceLogs')
  }
  let aggregateBytes = 0
  return value.map((item, index) => {
    const record = objectValue(item, `request.remoteDeviceLogs[${index}]`)
    const rawLogs = record.logs
    if (!Array.isArray(rawLogs) || rawLogs.length > MAX_REMOTE_LOGS_PER_BUNDLE) {
      invalidParam(`request.remoteDeviceLogs[${index}].logs`)
    }
    const deviceId = requiredStringValue(
      record.deviceId,
      `request.remoteDeviceLogs[${index}].deviceId`
    )
    if (deviceId.length > MAX_REMOTE_METADATA_CHARS) {
      invalidParam(`request.remoteDeviceLogs[${index}].deviceId`)
    }
    const deviceName = boundedNullableString(
      record.deviceName,
      `request.remoteDeviceLogs[${index}].deviceName`,
      MAX_REMOTE_METADATA_CHARS
    )
    const executorVersion = boundedNullableString(
      record.executorVersion,
      `request.remoteDeviceLogs[${index}].executorVersion`,
      MAX_REMOTE_METADATA_CHARS
    )
    const os = boundedNullableString(
      record.os,
      `request.remoteDeviceLogs[${index}].os`,
      MAX_REMOTE_METADATA_CHARS
    )
    const arch = boundedNullableString(
      record.arch,
      `request.remoteDeviceLogs[${index}].arch`,
      MAX_REMOTE_METADATA_CHARS
    )
    const warning = boundedNullableString(
      record.warning,
      `request.remoteDeviceLogs[${index}].warning`,
      MAX_REMOTE_WARNING_CHARS
    )
    const headerEstimateBytes = Buffer.byteLength(
      `${deviceName ?? ''}${executorVersion ?? ''}${os ?? ''}${arch ?? ''}`,
      'utf8'
    )
    aggregateBytes += Buffer.byteLength(warning ?? '', 'utf8')
    const logs = rawLogs.map((logItem, logIndex) => {
      const logRecord = objectValue(logItem, `request.remoteDeviceLogs[${index}].logs[${logIndex}]`)
      const rawName = requiredStringValue(
        logRecord.name,
        `request.remoteDeviceLogs[${index}].logs[${logIndex}].name`
      )
      const name = rawName.slice(0, MAX_REMOTE_METADATA_CHARS)
      if (typeof logRecord.content !== 'string') {
        invalidParam(`request.remoteDeviceLogs[${index}].logs[${logIndex}].content`)
      }
      aggregateBytes += Buffer.byteLength(logRecord.content, 'utf8') + headerEstimateBytes
      if (aggregateBytes > MAX_REMOTE_TOTAL_BYTES) {
        invalidParam('request.remoteDeviceLogs')
      }
      return {
        name,
        content: logRecord.content,
        truncated:
          logRecord.truncated === undefined
            ? undefined
            : requiredBooleanValue(
                logRecord.truncated,
                `request.remoteDeviceLogs[${index}].logs[${logIndex}].truncated`
              ),
        sourceBytes:
          logRecord.sourceBytes === undefined
            ? undefined
            : typeof logRecord.sourceBytes === 'number' && Number.isFinite(logRecord.sourceBytes)
              ? logRecord.sourceBytes
              : invalidParam(`request.remoteDeviceLogs[${index}].logs[${logIndex}].sourceBytes`),
      }
    })
    return {
      deviceId,
      deviceName,
      executorVersion,
      os,
      arch,
      warning,
      logs,
    }
  })
}

function feedbackDecisionParam(params: Record<string, unknown>): string {
  return requiredStringValue(recordParam(params, 'decision').stagingId, 'decision.stagingId')
}

function recordParam(params: Record<string, unknown>, key: string): Record<string, unknown> {
  return objectValue(params[key], key)
}

function workspaceOpenerFailure(
  operation: 'open_file' | 'open_workspace',
  opener: string,
  path: string,
  cause: unknown
): HostCapabilityError {
  const error = cause instanceof Error ? cause : new Error(String(cause))
  const errorCode = (cause as NodeJS.ErrnoException | undefined)?.code
  console.error('[WorkspaceOpener] launch failed', {
    operation,
    opener,
    path,
    errorName: error.name,
    errorCode,
    message: error.message,
  })
  return new HostCapabilityError('workspace_opener_failed', error.message, { cause })
}

function objectValue(value: unknown, key: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidParam(key)
  return value as Record<string, unknown>
}

function requiredStringValue(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) invalidParam(key)
  return value.trim()
}

function requiredBooleanValue(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') invalidParam(key)
  return value
}

export function registerBrowserHistoryCapabilities(
  router: HostCapabilityRouter,
  browser: EmbeddedBrowserManager
): void {
  router.register('browser.historySearch', params =>
    browser.searchHistory({
      text: optionalStringParam(params, 'text') ?? '',
      endTimeMs: nullableIntegerParam(params, 'endTimeMs') ?? null,
      offset: integerParam(params, 'offset') ?? 0,
      maxResults: integerParam(params, 'maxResults') ?? 100,
      ...(params.distinctUrls === true && { distinctUrls: true }),
      ...(params.actor === 'agent' || params.actor === 'user' || params.actor === 'unknown'
        ? { actor: params.actor }
        : {}),
    })
  )
  router.register('browser.historyRemove', params =>
    browser.removeHistory(stringArrayParam(params, 'ids') ?? [])
  )
}

function requiredSmartApps(resolveSmartApps: () => SmartAppManager | null): SmartAppManager {
  const smartApps = resolveSmartApps()
  if (!smartApps) {
    throw new HostCapabilityError('smart_apps_unavailable', 'Smart app manager is unavailable')
  }
  return smartApps
}

function requiredCoreDshPluginService(services: ElectronDesktopServices): CoreDshPluginService {
  const service = services.coreDshPlugins()
  if (!service) {
    throw new HostCapabilityError(
      'capability_unavailable',
      'Core DSH plugin management requires the managed desktop runtime'
    )
  }
  return service
}

function requiredPluginDevelopmentService(
  services: ElectronDesktopServices
): PluginDevelopmentService {
  const service = services.pluginDevelopment()
  if (!service) {
    throw new HostCapabilityError(
      'capability_unavailable',
      'Wework plugin development is unavailable in this instance'
    )
  }
  return service
}

function requiredWindow(resolveWindow: () => BrowserWindow | null): BrowserWindow {
  const target = resolveWindow()
  if (!target || target.isDestroyed()) {
    throw new HostCapabilityError('window_unavailable', 'Desktop window is unavailable')
  }
  return target
}

function requireActiveIsolatedClipboardLease(
  activeLease: string | null,
  params: Record<string, unknown>,
  resolveWindow: () => BrowserWindow | null
): void {
  const leaseId = stringParam(params, 'leaseId')
  if (activeLease !== leaseId) {
    throw new HostCapabilityError(
      'isolated_clipboard_inactive',
      'The isolated clipboard lease is no longer active'
    )
  }
  if (!requiredWindow(resolveWindow).isFocused()) {
    throw new HostCapabilityError(
      'window_not_focused',
      'The isolated clipboard is available only while the Wework window is focused'
    )
  }
}

function browserTargets<T>(
  params: Record<string, unknown>,
  key: 'nativeLabel' | 'observerId',
  make: (label: string, id: string) => T
) {
  if (!Array.isArray(params.targets)) invalidParam('targets')
  return Array.from(params.targets, item => {
    const target = objectValue(item, 'targets')
    const label = stringParam(target, 'label')
    const id = stringParam(target, key)
    if (label.length > MAX_BROWSER_LABEL_LENGTH || label !== target.label || id !== target[key])
      invalidParam('targets')
    return make(label, id)
  })
}

function stringParam(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new HostCapabilityError('invalid_params', `${key} is required`)
  }
  return value.trim()
}

function rawStringParam(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== 'string') {
    throw new HostCapabilityError('invalid_params', `${key} must be a string`)
  }
  return value
}

function messageBoxOptions(params: Record<string, unknown>): MessageBoxOptions {
  return compact({
    message: stringParam(params, 'message'),
    type: enumParam(params, 'type', ['none', 'info', 'error', 'question', 'warning']),
    buttons: stringArrayParam(params, 'buttons'),
    defaultId: integerParam(params, 'defaultId'),
    title: optionalStringParam(params, 'title'),
    detail: optionalStringParam(params, 'detail'),
    checkboxLabel: optionalStringParam(params, 'checkboxLabel'),
    checkboxChecked: booleanParam(params, 'checkboxChecked'),
    textWidth: integerParam(params, 'textWidth'),
    cancelId: integerParam(params, 'cancelId'),
    noLink: booleanParam(params, 'noLink'),
    normalizeAccessKeys: booleanParam(params, 'normalizeAccessKeys'),
  })
}

function openDialogOptions(params: Record<string, unknown>): OpenDialogOptions {
  return compact({
    title: optionalStringParam(params, 'title'),
    defaultPath: optionalStringParam(params, 'defaultPath'),
    buttonLabel: optionalStringParam(params, 'buttonLabel'),
    filters: fileFiltersParam(params),
    properties: enumArrayParam(params, 'properties', [
      'openFile',
      'openDirectory',
      'multiSelections',
      'showHiddenFiles',
      'createDirectory',
      'promptToCreate',
      'noResolveAliases',
      'treatPackageAsDirectory',
      'dontAddToRecent',
    ]),
    message: optionalStringParam(params, 'message'),
    securityScopedBookmarks: booleanParam(params, 'securityScopedBookmarks'),
  })
}

function saveDialogOptions(params: Record<string, unknown>): SaveDialogOptions {
  return compact({
    title: optionalStringParam(params, 'title'),
    defaultPath: optionalStringParam(params, 'defaultPath'),
    buttonLabel: optionalStringParam(params, 'buttonLabel'),
    filters: fileFiltersParam(params),
    message: optionalStringParam(params, 'message'),
    nameFieldLabel: optionalStringParam(params, 'nameFieldLabel'),
    showsTagField: booleanParam(params, 'showsTagField'),
    properties: enumArrayParam(params, 'properties', [
      'showHiddenFiles',
      'createDirectory',
      'treatPackageAsDirectory',
      'showOverwriteConfirmation',
      'dontAddToRecent',
    ]),
    securityScopedBookmarks: booleanParam(params, 'securityScopedBookmarks'),
  })
}

function optionalStringParam(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') invalidParam(key)
  return value
}

function nullableStringParam(
  params: Record<string, unknown>,
  key: string
): string | null | undefined {
  if (params[key] === null) return null
  return optionalStringParam(params, key)
}

function stringArrayParam(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    invalidParam(key)
  }
  return [...value] as string[]
}

function additionalModelRoutesParam(
  params: Record<string, unknown>,
  key: string
): Array<{ modelKey: string; displayName: string; baseUrl: string }> | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) invalidParam(key)
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalidParam(key)
    const route = item as Record<string, unknown>
    return {
      modelKey: stringParam(route, 'modelKey'),
      displayName: stringParam(route, 'displayName'),
      baseUrl: stringParam(route, 'baseUrl'),
    }
  })
}

function nullableStringArrayParam(
  params: Record<string, unknown>,
  key: string
): string[] | null | undefined {
  if (params[key] === null) return null
  return stringArrayParam(params, key)
}

function booleanParam(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalidParam(key)
  return value
}

/**
 * Parses the capability map reported by the renderer. Unknown keys are
 * accepted so a newer renderer can add capabilities without a host update,
 * but every declared value must be a boolean.
 */
function capabilityStateParam(
  params: Record<string, unknown>,
  key = 'capabilities'
): ApplicationMenuCapabilityState {
  const value = params[key]
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidParam(key)
  const record = value as Record<string, unknown>
  const state: ApplicationMenuCapabilityState = {}
  for (const [name, entry] of Object.entries(record)) {
    if (typeof entry !== 'boolean') invalidParam(key)
    state[name as keyof ApplicationMenuCapabilityState] = entry
  }
  return state
}

function stringRecordParam(params: Record<string, unknown>, key: string): Record<string, string> {
  const value = params[key]
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidParam(key)
  const record = value as Record<string, unknown>
  if (Object.values(record).some(entry => typeof entry !== 'string')) invalidParam(key)
  return { ...record } as Record<string, string>
}

function nullableStringRecordParam(
  params: Record<string, unknown>,
  key: string
): Record<string, string | null> {
  const value = params[key]
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidParam(key)
  const record = value as Record<string, unknown>
  if (Object.values(record).some(entry => entry !== null && typeof entry !== 'string')) {
    invalidParam(key)
  }
  return { ...record } as Record<string, string | null>
}

function integerParam(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalidParam(key)
  return value as number
}

function numberParam(params: Record<string, unknown>, key: string): number {
  const value = params[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) invalidParam(key)
  return value
}

function nullableNumberParam(
  params: Record<string, unknown>,
  key: string
): number | null | undefined {
  if (params[key] === null) return null
  if (params[key] === undefined) return undefined
  return numberParam(params, key)
}

function browserBoundsParam(params: Record<string, unknown>): BrowserBounds {
  const bounds = params.bounds
  if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds)) {
    invalidParam('bounds')
  }
  const record = bounds as Record<string, unknown>
  return {
    x: numberParam(record, 'x'),
    y: numberParam(record, 'y'),
    width: numberParam(record, 'width'),
    height: numberParam(record, 'height'),
  }
}

function browserOpenSourceParam(params: Record<string, unknown>): BrowserOpenSource | undefined {
  const source = optionalStringParam(params, 'source')
  if (source === undefined) return undefined
  if (source === 'user' || source === 'agent' || source === 'popup' || source === 'restore')
    return source
  invalidParam('source')
}

function ownerCaptureRectParam(params: Record<string, unknown>): BrowserBounds {
  const input = {
    x: numberParam(params, 'x'),
    y: numberParam(params, 'y'),
    width: numberParam(params, 'width'),
    height: numberParam(params, 'height'),
  }
  if (input.x < 0 || input.y < 0 || input.width < 1 || input.height < 1) {
    invalidParam('capture rect')
  }
  const x = Math.floor(input.x)
  const y = Math.floor(input.y)
  const width = Math.ceil(input.x + input.width) - x
  const height = Math.ceil(input.y + input.height) - y
  if (
    width > MAX_CAPTURE_WIDTH ||
    height > MAX_CAPTURE_HEIGHT ||
    width * height > MAX_CAPTURE_PIXELS
  ) {
    invalidParam('capture rect')
  }
  return { x, y, width, height }
}

function systemDragPayload(params: Record<string, unknown>): {
  action: 'new-chat' | 'follow-up' | 'stash'
  text: string | null
  paths: string[]
} {
  const payload = params.payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalidParam('payload')
  const record = payload as Record<string, unknown>
  const action = enumParam(record, 'action', ['new-chat', 'follow-up', 'stash'])
  if (!action) invalidParam('payload.action')
  const text = nullableStringParam(record, 'text') ?? null
  const paths = stringArrayParam(record, 'paths') ?? []
  if (!text?.trim() && paths.length === 0) invalidParam('payload')
  return { action, text, paths }
}

function trayMenuStateParam(params: Record<string, unknown>): TrayMenuState {
  const state = objectParam(params, 'state')
  return {
    language: stringParam(state, 'language'),
    usageTitle: nullableStringParam(state, 'usageTitle') ?? null,
    usageTooltip: nullableStringParam(state, 'usageTooltip') ?? null,
    running: trayTaskItemsParam(state, 'running'),
    runningMore: trayTaskItemsParam(state, 'runningMore'),
    unread: trayTaskItemsParam(state, 'unread'),
    unreadMore: trayTaskItemsParam(state, 'unreadMore'),
    pinned: trayTaskItemsParam(state, 'pinned'),
    pinnedMore: trayTaskItemsParam(state, 'pinnedMore'),
    recent: trayTaskItemsParam(state, 'recent'),
    recentMore: trayTaskItemsParam(state, 'recentMore'),
    hasRunningTasks: requiredBooleanParam(state, 'hasRunningTasks'),
    showRunningStatus: requiredBooleanParam(state, 'showRunningStatus'),
    runningCount: requiredIntegerParam(state, 'runningCount'),
    runningRevision: requiredIntegerParam(state, 'runningRevision'),
    unreadCount: requiredIntegerParam(state, 'unreadCount'),
  }
}

function trayTaskItemsParam(
  params: Record<string, unknown>,
  key: string
): TrayMenuState['running'] {
  const value = params[key]
  if (!Array.isArray(value)) invalidParam(key)
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalidParam(`${key}[${index}]`)
    }
    const record = item as Record<string, unknown>
    return {
      id: stringParam(record, 'id'),
      title: optionalStringParam(record, 'title') ?? '',
      projectName: optionalStringParam(record, 'projectName') ?? '',
    }
  })
}

function trayActivationParam(params: Record<string, unknown>): TrayActivation {
  const activation = objectParam(params, 'activation')
  const type = enumParam(activation, 'type', ['click', 'double-click', 'menu-item'])
  if (type === 'click' || type === 'double-click') return { type }
  if (type === 'menu-item') {
    return { type, menuItemId: stringParam(activation, 'menuItemId') }
  }
  invalidParam('activation.type')
}

function objectParam(params: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = params[key]
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidParam(key)
  return value as Record<string, unknown>
}

function requiredIntegerParam(params: Record<string, unknown>, key: string): number {
  const value = integerParam(params, key)
  if (value === undefined) invalidParam(key)
  return value
}

function requiredBooleanParam(params: Record<string, unknown>, key: string): boolean {
  const value = booleanParam(params, key)
  if (value === undefined) invalidParam(key)
  return value
}

function nullableIntegerParam(
  params: Record<string, unknown>,
  key: string
): number | null | undefined {
  if (params[key] === null) return null
  return integerParam(params, key)
}

function enumParam<const Value extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly Value[]
): Value | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !allowed.includes(value as Value)) {
    invalidParam(key)
  }
  return value as Value
}

function enumArrayParam<const Value extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly Value[]
): Value[] | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    value.some(item => typeof item !== 'string' || !allowed.includes(item as Value))
  ) {
    invalidParam(key)
  }
  return [...value] as Value[]
}

function fileFiltersParam(params: Record<string, unknown>): FileFilter[] | undefined {
  const value = params.filters
  if (value === undefined) return undefined
  if (!Array.isArray(value)) invalidParam('filters')
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalidParam(`filters[${index}]`)
    }
    const filter = item as Record<string, unknown>
    const name = optionalStringParam(filter, 'name')
    const extensions = stringArrayParam(filter, 'extensions')
    if (name === undefined || extensions === undefined) {
      invalidParam(`filters[${index}]`)
    }
    return { name, extensions }
  })
}

function compact<Value extends object>(value: Value): Value {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Value
}

function requiredAppUpdates(value: AppUpdateController | undefined): AppUpdateController {
  if (!value) throw new HostCapabilityError('capability_unavailable', 'App updates are unavailable')
  return value
}

function requiredBrowserAnnotations(
  annotations: BrowserAnnotationController | undefined
): BrowserAnnotationController {
  if (!annotations) {
    throw new HostCapabilityError('capability_unavailable', 'Browser annotations are unavailable')
  }
  return annotations
}

function updateChannelParam(params: Record<string, unknown>): WeworkUpdateChannel {
  const channel = stringParam(params, 'channel')
  if (channel !== 'stable' && channel !== 'beta') invalidParam('channel')
  return channel
}

function invalidParam(key: string): never {
  throw new HostCapabilityError('invalid_params', `${key} is invalid`)
}
