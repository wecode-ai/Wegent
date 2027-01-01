import type { DeviceSurfaceLaunchAction } from '@/extensions/device-surface-contract'
import type { WorkspaceSessionApi } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import {
  supportsCloudSessions,
  supportsLocalTerminalLaunch,
  supportsRemoteSessions,
  supportsRemoteTerminalSessions,
} from '@/lib/device-capabilities'
import { isLocalTerminalAvailable } from '@/lib/local-terminal'
import { cn } from '@/lib/utils'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import { deviceSurfaceExtension } from '@extensions/device-surface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Loader2, SquareTerminal } from 'lucide-react'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { WorkspacePanelRenderContext } from '../desktopWorkbenchPaneTypes'
import { WorkspaceTerminalWindow } from './WorkspaceTerminalWindow'
import {
  getProjectDeviceId,
  getProjectLocalPath,
  usesLocalProjectConfig,
  type WorkspacePanelMenuActions,
} from './workspace-panel-tools'
import {
  createWorkspacePanelCardsState,
  type WorkspacePanelCardsContext,
} from './workspacePanelCardsState'

interface WorkspacePanelCardsProps {
  showWorkbenchBackground?: boolean
  panelContext: WorkspacePanelRenderContext
  onRequestClose?: () => void
  panelActive: boolean
  panelVisible: boolean
  testIdsEnabled?: boolean
  onTerminalTitleChange?: (title: string) => void
  onMenuActionsChange?: (actions: WorkspacePanelMenuActions | null) => void
  workspaceSessionApi?: WorkspaceSessionApi
}

export function WorkspacePanelCards({
  showWorkbenchBackground = false,
  panelContext: {
    currentProject,
    devices,
    workspaceTarget,
    preferLocalTerminal,
    terminalContextTitle,
    taskId: activeWorkspaceTaskId,
  },
  onRequestClose,
  panelActive,
  panelVisible,
  testIdsEnabled = true,
  onTerminalTitleChange,
  onMenuActionsChange,
  workspaceSessionApi,
}: WorkspacePanelCardsProps) {
  const { t, i18n } = useTranslation('common')
  const testId = (value: string) => (testIdsEnabled ? value : undefined)
  const [source] = useState(createWorkspacePanelCardsState)
  const projectDeviceId = getProjectDeviceId(currentProject)
  const workspaceSource = workspaceTarget?.source
  const activeWorkspaceDeviceId = workspaceTarget?.deviceId ?? projectDeviceId
  const activeWorkspacePath =
    workspaceTarget?.path ?? (currentProject ? getProjectLocalPath(currentProject) : undefined)
  const projectDevice = activeWorkspaceDeviceId
    ? (findWorkbenchDevice(devices, activeWorkspaceDeviceId) ?? undefined)
    : undefined
  const cloudToolsAvailable = Boolean(
    projectDevice && supportsCloudSessions(projectDevice, activeWorkspaceDeviceId)
  )
  const deviceSurfaceAvailable = Boolean(
    deviceSurfaceExtension.available &&
    projectDevice &&
    deviceSurfaceExtension.supportsDevice(projectDevice, activeWorkspaceDeviceId)
  )
  const language = i18n.resolvedLanguage ?? i18n.language
  const deviceSurfaceMenuItem = useMemo(
    () => deviceSurfaceExtension.workspaceMenuItem(language),
    [language]
  )
  const remoteSessionTarget = Boolean(
    projectDevice &&
    (supportsCloudSessions(projectDevice, activeWorkspaceDeviceId) ||
      supportsRemoteSessions(projectDevice, activeWorkspaceDeviceId))
  )
  const remoteTerminalAvailable = Boolean(
    remoteSessionTarget &&
    projectDevice &&
    supportsRemoteTerminalSessions(projectDevice, activeWorkspaceDeviceId)
  )
  const remoteWorkspaceSession = Boolean(
    workspaceTarget?.workspaceSource === 'remote' || remoteSessionTarget
  )
  const localProjectConfigTerminal =
    workspaceSource !== 'runtime' && (preferLocalTerminal || usesLocalProjectConfig(currentProject))
  const localTerminalSupported = Boolean(
    !remoteWorkspaceSession &&
    (localProjectConfigTerminal || (projectDevice && supportsLocalTerminalLaunch(projectDevice)))
  )
  const localTerminalRuntimeAvailable = isLocalTerminalAvailable()
  const localTerminalCheckKey = [
    localTerminalRuntimeAvailable ? 'electron' : 'unavailable',
    projectDevice?.device_id ?? '',
    projectDevice?.device_type ?? '',
    projectDevice?.bind_shell ?? '',
    activeWorkspacePath ?? '',
  ].join(':')
  const hasWorkspaceContext = Boolean(currentProject || workspaceTarget)
  const localTerminalLaunchable = Boolean(localTerminalSupported && localTerminalRuntimeAvailable)
  const useDeviceTerminalSession = Boolean(remoteWorkspaceSession && workspaceTarget)
  const projectTerminalAvailable =
    localTerminalLaunchable ||
    (!localTerminalSupported &&
      (Boolean(currentProject) || Boolean(workspaceSource === 'runtime' && activeWorkspacePath)) &&
      remoteTerminalAvailable)
  const showTerminalEntry = Boolean(
    projectTerminalAvailable || (hasWorkspaceContext && remoteSessionTarget)
  )
  const launchKey = hasWorkspaceContext
    ? [
        currentProject?.id ?? 'workspace',
        activeWorkspaceDeviceId ?? '',
        localTerminalCheckKey,
        localTerminalSupported ? 'local' : useDeviceTerminalSession ? 'device' : 'project',
      ].join(':')
    : ''
  const context = useMemo<WorkspacePanelCardsContext>(
    () => ({
      launchKey,
      currentProject,
      activeWorkspaceDeviceId,
      activeWorkspacePath,
      activeWorkspaceTaskId,
      hasWorkspaceContext,
      localTerminalSupported,
      localTerminalRuntimeAvailable,
      localTerminalCheckKey,
      projectTerminalAvailable,
      useDeviceTerminalSession,
      panelActive,
      panelVisible,
      terminalContextTitle,
      workspaceSessionApi,
      showTerminalEntry,
      deviceSurfaceAvailable,
      deviceSurfaceMenuItem,
      deviceOnline: projectDevice?.status === 'online',
      unavailableMessage: t('workbench.project_terminal_unavailable_tooltip'),
      localUnavailableMessage: t('workbench.terminal_local_unavailable'),
      onTerminalTitleChange,
      onMenuActionsChange,
      onRequestClose,
    }),
    [
      launchKey,
      currentProject,
      activeWorkspaceDeviceId,
      activeWorkspacePath,
      activeWorkspaceTaskId,
      hasWorkspaceContext,
      localTerminalSupported,
      localTerminalRuntimeAvailable,
      localTerminalCheckKey,
      projectTerminalAvailable,
      useDeviceTerminalSession,
      panelActive,
      panelVisible,
      terminalContextTitle,
      workspaceSessionApi,
      showTerminalEntry,
      deviceSurfaceAvailable,
      deviceSurfaceMenuItem,
      projectDevice?.status,
      t,
      onTerminalTitleChange,
      onMenuActionsChange,
      onRequestClose,
    ]
  )
  const session = useSyncExternalStore(source.subscribeSession, source.getSessionSnapshot)
  const subscribeTools = useCallback(
    (notify: () => void) => source.subscribeTools(notify, context),
    [source, context]
  )
  const toolState = useSyncExternalStore(subscribeTools, source.getToolsSnapshot)
  const availableTools =
    toolState.launchKey === launchKey ? toolState.availableTools : { terminal: true }
  const error = toolState.launchKey === launchKey ? toolState.error : null
  const loadingTool = toolState.launchKey === launchKey ? toolState.loadingTool : null
  const localTerminalCheckPending = Boolean(
    localTerminalSupported &&
    localTerminalRuntimeAvailable &&
    toolState.localTerminalCheck.key !== localTerminalCheckKey
  )
  const toolsDisabled = !hasWorkspaceContext || Boolean(loadingTool)
  const hasLimitedProjectTools = Boolean(
    hasWorkspaceContext && !cloudToolsAvailable && !localTerminalCheckPending && !showTerminalEntry
  )
  const handleTerminalClick = () => void source.startTerminal(launchKey)
  const handleExtensionBusyChange = useCallback(
    (busy: boolean) => source.extensionBusy(launchKey, busy),
    [source, launchKey]
  )
  const setProjectError = useCallback(
    (error: string | null) => source.extensionError(launchKey, error),
    [source, launchKey]
  )
  const handleExtensionOpened = useCallback(
    () => source.extensionOpened(launchKey),
    [source, launchKey]
  )
  const handleExtensionLaunchActionChange = useCallback(
    (action: DeviceSurfaceLaunchAction | null) => source.setExtensionAction(launchKey, action),
    [source, launchKey]
  )
  return (
    <div className="relative h-full min-h-0 w-full">
      {session && (
        <WorkspaceTerminalWindow
          showWorkbenchBackground={showWorkbenchBackground}
          panelActive={panelActive}
          testIdsEnabled={testIdsEnabled}
          session={session}
          onExit={source.exited}
          onTitleChange={source.titleChanged}
        />
      )}
      {session && error && (
        <p
          data-testid={testId('workspace-tool-error')}
          role="alert"
          className="pointer-events-none absolute left-1/2 top-2 z-20 [overflow-wrap:anywhere] -translate-x-1/2 rounded-md bg-destructive/10 px-3 py-1.5 text-sm leading-[18px] text-destructive shadow-sm wework:bg-red-50 wework:text-red-600 wework:dark:bg-red-950/80 wework:dark:text-red-300"
        >
          {error}
        </p>
      )}
      <div
        data-testid={session ? undefined : testId('workspace-tool-launcher')}
        className={cn('h-full min-h-0 w-full flex-col', session ? 'hidden' : 'flex')}
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-8 py-6">
          {!hasWorkspaceContext && (
            <p className="text-center text-sm leading-[18px] text-text-secondary">
              {t('workbench.project_tool_requires_project', '请选择项目后使用')}
            </p>
          )}
          {error && (
            <p
              data-testid={session ? undefined : testId('workspace-tool-error')}
              className="text-center text-sm leading-[18px] text-destructive [overflow-wrap:anywhere] wework:text-red-500"
              role="alert"
            >
              {error}
            </p>
          )}
          {hasLimitedProjectTools && (
            <div
              data-testid={testId('workspace-local-device-limited-tools')}
              className="rounded-lg border border-border bg-surface px-4 py-5 text-center"
            >
              <p className="text-sm font-semibold text-text-primary">
                {t('workbench.local_device_limited_tools_title')}
              </p>
              <p className="mt-2 text-sm leading-[18px] text-text-secondary">
                {t('workbench.local_device_limited_tools_desc')}
              </p>
            </div>
          )}
          {(showTerminalEntry || deviceSurfaceAvailable) && (
            <div className="grid w-full grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-4">
              {showTerminalEntry && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={session ? undefined : testId('workspace-terminal-card')}
                  onClick={handleTerminalClick}
                  disabled={toolsDisabled || !projectTerminalAvailable || !availableTools.terminal}
                  tooltip={
                    !projectTerminalAvailable
                      ? t('workbench.project_terminal_unavailable_tooltip')
                      : undefined
                  }
                  className="flex min-h-[132px] flex-col items-center justify-center rounded-lg bg-surface text-center hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {loadingTool === 'terminal' ? (
                    <Loader2 className="mb-5 h-7 w-7 animate-spin text-text-secondary" />
                  ) : (
                    <SquareTerminal className="mb-5 h-7 w-7 text-text-secondary" />
                  )}
                  <span className="text-sm font-semibold text-text-primary">
                    {t('workbench.terminal', '终端')}
                  </span>
                  <span className="mt-2 text-sm leading-[18px] text-text-secondary">
                    {!projectTerminalAvailable
                      ? t('workbench.project_terminal_disabled_by_device')
                      : availableTools.terminal
                        ? t('workbench.start_shell', '启动交互式 shell')
                        : t('workbench.project_tool_unavailable', '暂不可用')}
                  </span>
                </ControlButton>
              )}
              {deviceSurfaceAvailable && activeWorkspaceDeviceId && (
                <deviceSurfaceExtension.WorkspaceAction
                  contextKey={launchKey}
                  deviceId={activeWorkspaceDeviceId}
                  disabled={toolsDisabled || projectDevice?.status !== 'online'}
                  onBusyChange={handleExtensionBusyChange}
                  onErrorChange={setProjectError}
                  onLaunchActionChange={handleExtensionLaunchActionChange}
                  onOpened={handleExtensionOpened}
                  testIdsEnabled={testIdsEnabled && !session}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
