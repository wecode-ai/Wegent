export const HOST_PROTOCOL_VERSION = 1

export const HOST_CAPABILITIES = [
  'mcpApps.createDocument',
  'mcpApps.releaseDocument',
  'mcpApps.retainSession',
  'mcpApps.releaseSession',
  'mcpApps.saveFile',
  'e2e.mcpAppFrame',
  'e2e.mcpAppDiscoveryFault',
  'e2e.inlineVisualizationFrame',
  'e2e.projectWorkbenchFrame',
  'app.getVersion',
  'appshots.capture',
  'appshots.getStatus',
  'appshots.openPermissionSettings',
  'app.quit',
  'app.relaunch',
  'appUpdate.check',
  'appUpdate.download',
  'appUpdate.downloadProgress',
  'appUpdate.install',
  'appUpdate.previousRelease',
  'appUpdate.rollback',
  'avatarThemes.list',
  'avatarThemes.read',
  'avatarThemes.save',
  'avatarThemes.remove',
  'attachment.abort',
  'attachment.append',
  'attachment.begin',
  'attachment.finish',
  'browser.profile',
  'browser.searchDownloads',
  'browser.takeDraftImage',
  'browser.newWindow',
  'browser.stop',
  'browser.print',
  'browser.copyScreenshot',
  'browser.setMuted',
  'browser.capture',
  'browser.readProjectTable',
  'browser.projectPage',
  'browser.projectPost',
  'browser.annotation.clear',
  'browser.annotation.setOriginalView',
  'browser.annotation.start',
  'browser.annotation.state',
  'browser.annotation.stop',
  'browser.clearData',
  'browser.closeBackgroundPage',
  'browser.createBackgroundPage',
  'browser.close',
  'browser.closeMany',
  'browser.deleteDownload',
  'browser.listDownloads',
  'browser.removeDownloadRecord',
  'browser.openDownload',
  'browser.revealDownload',
  'browser.openDownloadsFolder',
  'browser.evaluate',
  'browser.goBack',
  'browser.goForward',
  'browser.historyRemove',
  'browser.historySearch',
  'browser.navigateBackgroundPage',
  'browser.setBackgroundPageUserAgent',
  'browser.navigate',
  'browser.notifyAgentCursorArrived',
  'browser.open',
  'browser.openExternal',
  'browser.pageState',
  'browser.backgroundPageState',
  'browser.pauseDownload',
  'browser.relabel',
  'browser.reload',
  'browser.agentApprovalStates',
  'browser.resolveAgentApproval',
  'browser.resumeDownload',
  'browser.removeRequestHeaderRule',
  'browser.setRequestHeaderRule',
  'browser.setActiveTab',
  'browser.setAgentControlPaused',
  'browser.setBounds',
  'browser.setFindOpen',
  'browser.setDeviceMetrics',
  'browser.setRightPanelShortcut',
  'browser.completeViewportResize',
  'browser.setViewportObservers',
  'browser.setZoom',
  'clipboard.convertImageToPng',
  'clipboard.readWorkspacePaths',
  'clipboard.writeText',
  'isolatedClipboard.activate',
  'isolatedClipboard.deactivate',
  'isolatedClipboard.readText',
  'isolatedClipboard.writeText',
  'computerUse.openAccessibilitySettings',
  'computerUse.openScreenRecordingSettings',
  'computerUse.requestPermissions',
  'computerUse.revealPermissionApp',
  'computerUse.copyPermissionAppPath',
  'computerUse.takeOver',
  'computerUse.setEnabled',
  'computerUse.setBackgroundOnly',
  'computerUse.setPreviewEnabled',
  'computerUse.verifyPreview',
  'computerUse.resume',
  'computerUse.listApps',
  'computerUse.resolveApp',
  'computerUse.revokeApp',
  'computerUse.status',
  'computerUse.stopCurrentAction',
  'applicationMenu.popup',
  'applicationMenu.setCapabilities',
  'applicationMenu.setLanguage',
  'dialog.message',
  'dialog.open',
  'dialog.save',
  'desktop.events',
  'deviceDiagnostics.microphone',
  'diagnostics.filePreview',
  'diagnostics.modelLoading',
  'developer.openDevTools',
  'developer.openLogDirectory',
  'developer.openProcessExplorer',
  'processExplorer.setAlwaysOnTop',
  'diagnostics.processSnapshot',
  'dshCapture.capabilities',
  'dshCapture.ownerRect',
  'e2e.capturePopoutWindow',
  'e2e.capturePrimaryView',
  'e2e.captureWorkspaceWindow',
  'e2e.closeMainWindow',
  'e2e.closeStartupSplash',
  'e2e.computerUsePanel',
  'e2e.activateNotification',
  'e2e.enqueueNotificationReply',
  'e2e.focusMainWindow',
  'e2e.focusWindow',
  'e2e.insertText',
  'e2e.pressKey',
  'e2e.getProcessSnapshot',
  'e2e.getProcessExplorerWindowSnapshot',
  'e2e.setProcessExplorerWindowSize',
  'e2e.closeProcessExplorerWindow',
  'e2e.setProcessExplorerWindowHidden',
  'e2e.spawnProcessExplorerFixture',
  'e2e.stopProcessExplorerFixture',
  'e2e.setReducedMotion',
  'e2e.getRendererHeapUsage',
  'e2e.getRuntimeDiagnostics',
  'e2e.getClipboardText',
  'e2e.getStartupSplashSnapshot',
  'e2e.inspectStartupSplash',
  'e2e.clickStartupSplash',
  'e2e.setStartupSplashSize',
  'e2e.setStartupLogPath',
  'e2e.getTraySnapshot',
  'e2e.getApplicationMenuSnapshot',
  'e2e.activateApplicationMenu',
  'e2e.hideMainWindow',
  'e2e.blurMainWindow',
  'e2e.getWindowFocusSnapshot',
  'e2e.getWindowBackgroundPolicy',
  'e2e.activateTray',
  'e2e.setMainWindowSize',
  'e2e.verifyEmbeddedBrowserDetachedInspector',
  'filesystem.inspectPaths',
  'filesystem.readFileChunk',
  'filesystem.stat',
  'feedback.destination',
  'feedback.lookup',
  'feedback.confirmBundle',
  'feedback.discardBundle',
  'feedback.previewBundle',
  'feedback.submitBundle',
  'maintenance.cleanupTemporaryImages',
  'maintenance.getSystemPressure',
  'notification.show',
  'notification.isSupported',
  'notification.openSettings',
  'notification.pendingReplies',
  'notification.acknowledgeReply',
  'modelConfiguration.read',
  'modelConfiguration.runtime',
  'modelConfiguration.requestRuntime',
  'modelConfiguration.test',
  'modelConfiguration.save',
  'modelConfiguration.choose',
  'modelConfiguration.open',
  'modelConfiguration.discover',
  'workbench.service',
  'preferences.get',
  'preferences.update',
  'rendererStorage.readRetirements',
  'rendererStorage.acknowledgeRetirement',
  'rendererStorage.initialize',
  'rendererStorage.update',
  'discovery.updateHistory',
  'pluginCatalog.readOpenAi',
  'pluginCatalog.writeOpenAi',
  'pluginCatalog.clearOpenAi',
  'secureStorage.delete',
  'secureStorage.get',
  'secureStorage.set',
  'pluginDevelopment.deleteData',
  'pluginDevelopment.classify',
  'pluginDevelopment.focus',
  'pluginDevelopment.initialize',
  'pluginDevelopment.list',
  'pluginDevelopment.observe',
  'pluginDevelopment.openDevTools',
  'pluginDevelopment.openLogDirectory',
  'pluginDevelopment.restartCoreDsh',
  'pluginDevelopment.start',
  'pluginDevelopment.stop',
  'pluginDevelopment.validate',
  'rendererHealth.getState',
  'renderer.startupFailed',
  'renderer.startupReady',
  'runtime.changeWorkbenchMode',
  'runtime.installCoreDshPlugin',
  'runtime.confirmRemoteTemporaryConnection',
  'runtime.approveTemporaryConnection',
  'runtime.temporaryConnectionApproval',
  'runtime.listCoreDshPlugins',
  'runtime.restartCoreDsh',
  'runtime.setCoreDshPluginEnabled',
  'runtime.submitTaskInput',
  'runtime.uninstallCoreDshPlugin',
  'runtime.updateCoreDshPlugin',
  'shell.openExternal',
  'shell.openPath',
  'shell.showItemInFolder',
  'smartApps.addPlugin',
  'smartApps.copyToDirectory',
  'smartApps.createDirectory',
  'smartApps.delete',
  'smartApps.download',
  'smartApps.export',
  'smartApps.exportToDownloads',
  'smartApps.inspectVerification',
  'smartApps.install',
  'smartApps.linkDirectory',
  'smartApps.list',
  'smartApps.listSummaries',
  'smartApps.preview',
  'smartApps.start',
  'smartApps.stop',
  'smartApps.storeAdditionalProxyTokens',
  'smartApps.storeContextToken',
  'smartApps.storeDecisionToken',
  'smartApps.storeProxyToken',
  'smartApps.takeAdditionalProxyTokens',
  'smartApps.takeContextToken',
  'smartApps.takeDecisionToken',
  'smartApps.takeProxyToken',
  'smartApps.update',
  'smartApps.upload',
  'smartApps.verify',
  'systemDrag.complete',
  'systemDrag.dismissPanel',
  'systemDrag.getContext',
  'systemDrag.panelVisible',
  'systemDrag.setContext',
  'systemDrag.showPanel',
  'systemDrag.takePending',
  'systemSleep.setTaskActivity',
  'tray.setState',
  'workspace.listOpeners',
  'workspace.listFileOpeners',
  'workspace.getDefaultFileOpenerIcon',
  'workspace.open',
  'workspace.openFile',
  'workspace.openFileWithApplication',
  'workspace.fileGitHubUrl',
  'workspace.copyFileContents',
  'workspace.saveFileAs',
  'workspace.pickOpener',
  'workspace.takePendingOpenRequests',
  'navigation.pendingSchemes',
  'navigation.acknowledgeScheme',
  'window.close',
  'window.closeWorkspace',
  'window.cancelCloseToTray',
  'window.closeToTray',
  'window.dismissPopout',
  'window.getState',
  'window.minimize',
  'window.openWorkspace',
  'window.openPopoutTaskInMain',
  'window.setPopoutMode',
  'window.showPopout',
  'window.showMain',
  'window.toggleMaximize',
  'weworkSync.accountScope',
  'weworkSync.createPersonalTask',
  'weworkSync.respondToPersonalApproval',
  'weworkSync.sendPersonalMessage',
  'weworkSync.readPortableFeed',
  'weworkSync.request',
] as const

export type HostCapability = (typeof HOST_CAPABILITIES)[number]

export interface HostInvocationContext {
  principal: string
  deferUntilResponseSent: (completion: HostCapabilityCompletion) => void
}

export type HostCapabilityCompletion = () => void | Promise<void>

export type HostCapabilityHandler = (
  params: Record<string, unknown>,
  context: HostInvocationContext
) => unknown | Promise<unknown>

interface HostInvocationOptions {
  onResponseSent?: (completion: HostCapabilityCompletion) => void
}

export class HostCapabilityError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'HostCapabilityError'
  }
}

export class HostCapabilityRouter {
  private readonly handlers = new Map<HostCapability, HostCapabilityHandler>()
  private readonly grants = new Map<string, ReadonlySet<HostCapability>>()

  register(capability: HostCapability, handler: HostCapabilityHandler): void {
    if (this.handlers.has(capability)) {
      throw new Error(`Host capability already registered: ${capability}`)
    }
    this.handlers.set(capability, handler)
  }

  grant(principal: string, capabilities: readonly HostCapability[]): void {
    this.grants.set(principal, new Set(capabilities))
  }

  describe(principal: string): HostCapability[] {
    return [...(this.grants.get(principal) ?? [])]
  }

  async invoke(
    principal: string,
    capability: string,
    params: Record<string, unknown>,
    options: HostInvocationOptions = {}
  ): Promise<unknown> {
    if (!isHostCapability(capability)) {
      throw new HostCapabilityError(
        'unknown_capability',
        `Unknown desktop capability: ${capability}`
      )
    }
    if (!this.grants.get(principal)?.has(capability)) {
      throw new HostCapabilityError(
        'capability_denied',
        `Principal ${principal} is not authorized for ${capability}`,
        { principal, capability }
      )
    }
    const handler = this.handlers.get(capability)
    if (!handler) {
      throw new HostCapabilityError(
        'capability_unavailable',
        `Desktop capability is unavailable: ${capability}`
      )
    }
    const completions: HostCapabilityCompletion[] = []
    const result = await handler(params, {
      principal,
      deferUntilResponseSent: completion => completions.push(completion),
    })
    if (options.onResponseSent) {
      completions.forEach(options.onResponseSent)
    } else {
      for (const completion of completions) await completion()
    }
    return result
  }
}

function isHostCapability(value: string): value is HostCapability {
  return (HOST_CAPABILITIES as readonly string[]).includes(value)
}
