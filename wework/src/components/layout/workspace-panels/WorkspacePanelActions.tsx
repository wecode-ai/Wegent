import { formatOperationError } from '@/lib/operation-error'
import { TitlebarTooltip } from '@/components/topnav/TitlebarTooltip'
import { Tooltip } from '@/components/ui/tooltip'
import type { WorkspaceSessionApi } from '@/features/workbench/workbenchServices'
import { useLocalWorkspaceOpeners } from '@/hooks/useLocalWorkspaceOpeners'
import { useTranslation } from '@/hooks/useTranslation'
import {
  supportsCloudSessions,
  supportsLocalTerminalLaunch,
  supportsRemoteCodeServerSessions,
  supportsRemoteSessions,
} from '@/lib/device-capabilities'
import { openExternalUrl } from '@/lib/external-links'
import {
  getActiveKeybinding,
  OPEN_TERMINAL_COMMAND,
  TOGGLE_SIDE_PANEL_COMMAND,
} from '@/lib/keybindings'
import {
  isLocalTerminalAvailable,
  openLocalWorkspace,
  pickLocalWorkspaceOpenerExe,
} from '@/lib/local-terminal'
import {
  DEFAULT_LOCAL_WORKSPACE_OPENER_ID,
  LOCAL_WORKSPACE_OPENERS,
  localWorkspaceOpenerLabel,
  type LocalWorkspaceOpenerId,
} from '@/lib/local-workspace-openers'
import { configuredWorkspacePath } from '@/lib/project-workspace'
import { navigateTo } from '@/lib/navigation'
import { cn } from '@/lib/utils'
import { findWorkbenchDevice, getProjectDeviceId } from '@/lib/workbench-device'
import {
  workspaceOpenerErrorMessage,
  workspaceOpenerShortcutErrorMessage,
} from '@/lib/workspace-opener-errors'
import {
  resolveWorkspaceOpener,
  setPreferredWorkspaceOpener,
  useWorkspaceOpenerDisplayPreferences,
  usePreferredWorkspaceOpener,
  visibleWorkspaceOpeners,
} from '@/lib/workspace-opener-preferences'
import type { DeviceInfo, ProjectWithTasks } from '@/types/api'
import type { WorkspaceTarget } from '@/types/workspace-files'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  AlertCircle,
  Loader2,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  RefreshCw,
} from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { DESKTOP_TOP_BAR_BUTTON_CLASS } from '../DesktopTopBar'
import { LocalWorkspaceOpenerIcon, LocalWorkspaceOpenerPicker } from './LocalWorkspaceOpenerMenu'

interface WorkspaceTargetActionsProps {
  currentProject?: ProjectWithTasks | null
  devices?: DeviceInfo[]
  workspaceTarget?: WorkspaceTarget | null
  workspaceSessionApi?: WorkspaceSessionApi
}

export const WorkspaceTargetActions = memo(function WorkspaceTargetActions({
  currentProject = null,
  devices = [],
  workspaceTarget = null,
  workspaceSessionApi,
}: WorkspaceTargetActionsProps) {
  const { t } = useTranslation('common')
  const [ideLoading, setIdeLoading] = useState(false)
  const [ideError, setIdeError] = useState<string | null>(null)
  const codeServerProjectDeviceId = workspaceTarget?.deviceId ?? getProjectDeviceId(currentProject)
  const canOpenCodeServer = Boolean(
    codeServerProjectDeviceId && (currentProject || workspaceTarget)
  )
  const codeServerDevice = codeServerProjectDeviceId
    ? findWorkbenchDevice(devices, codeServerProjectDeviceId)
    : undefined
  const remoteWorkspaceSession = Boolean(
    workspaceTarget?.workspaceSource === 'remote' ||
    (codeServerDevice &&
      (supportsCloudSessions(codeServerDevice, codeServerProjectDeviceId) ||
        supportsRemoteSessions(codeServerDevice, codeServerProjectDeviceId)))
  )
  const useDeviceCodeServerSession = Boolean(remoteWorkspaceSession && workspaceTarget)
  const codeServerEnabled = Boolean(
    workspaceSessionApi &&
    codeServerDevice &&
    supportsRemoteCodeServerSessions(codeServerDevice, codeServerProjectDeviceId)
  )
  const localWorkspacePath =
    workspaceTarget?.path ?? (currentProject ? configuredWorkspacePath(currentProject) : undefined)
  const normalizedWorkspacePath = localWorkspacePath?.trim()
  const preferredOpener = usePreferredWorkspaceOpener(normalizedWorkspacePath)
  const openerDisplayPreferences = useWorkspaceOpenerDisplayPreferences()
  const projectUsesLocalWorkspace = Boolean(
    currentProject &&
    (currentProject.config?.execution?.targetType === 'local' ||
      currentProject.config?.workspace?.source === 'local_path')
  )
  const localWorkspaceEnabled = Boolean(
    !remoteWorkspaceSession &&
    localWorkspacePath?.trim() &&
    isLocalTerminalAvailable() &&
    (projectUsesLocalWorkspace ||
      (codeServerDevice && supportsLocalTerminalLaunch(codeServerDevice)))
  )

  const openers = useLocalWorkspaceOpeners(localWorkspaceEnabled)
  const catalog = useMemo(
    () => visibleWorkspaceOpeners(openers.data ?? [], openerDisplayPreferences),
    [openers.data, openerDisplayPreferences]
  )
  const openerAvailability = catalog
    ? Object.fromEntries(catalog.map(item => [item.id, item.available]))
    : null
  const openerLabels = Object.fromEntries(
    (catalog ?? []).map(item => [item.id, localWorkspaceOpenerLabel(item, t)])
  )
  const refreshLocalWorkspaceOpeners = openers.refresh
  const openerLoadError =
    openers.status === 'error'
      ? String(openers.error)
      : workspaceOpenerShortcutErrorMessage(
          openers.data?.find(opener => opener.shortcutError)?.shortcutError,
          t
        )
  const handleChooseOther = async () => {
    const picked = await pickLocalWorkspaceOpenerExe()
    if (picked) {
      await refreshLocalWorkspaceOpeners()
    }
  }

  const availableOpenerIds = openerAvailability
    ? (Object.keys(openerAvailability) as LocalWorkspaceOpenerId[]).filter(
        id => openerAvailability[id] === true
      )
    : []
  const defaultOpener = openerAvailability
    ? resolveWorkspaceOpener(availableOpenerIds, preferredOpener)
    : DEFAULT_LOCAL_WORKSPACE_OPENER_ID
  const defaultFallbackOpener = LOCAL_WORKSPACE_OPENERS.find(
    opener => opener.id === (defaultOpener ?? 'vscode')
  )
  const defaultOpenerIconDataUrl = catalog?.find(
    opener => opener.id === (defaultOpener ?? 'vscode')
  )?.iconDataUrl
  const defaultOpenerLabel =
    (defaultOpener != null ? openerLabels[defaultOpener] : undefined) ??
    (defaultFallbackOpener ? localWorkspaceOpenerLabel(defaultFallbackOpener, t) : 'VS Code')

  const ideTitle = localWorkspaceEnabled
    ? t('workbench.open_project_ide_with', {
        opener: defaultOpenerLabel,
      })
    : codeServerEnabled
      ? t('workbench.open_project_ide')
      : t('workbench.project_ide_unavailable_tooltip')
  const getStartFailedMessage = (error: unknown) =>
    formatOperationError(error, t('workbench.project_ide_start_failed_message'))

  const handleOpenCodeServer = async () => {
    if (
      !codeServerProjectDeviceId ||
      !workspaceSessionApi ||
      ideLoading ||
      !codeServerEnabled ||
      (useDeviceCodeServerSession && !normalizedWorkspacePath)
    ) {
      return
    }
    setIdeLoading(true)
    setIdeError(null)
    try {
      const session = useDeviceCodeServerSession
        ? await workspaceSessionApi.startDeviceCodeServer(
            codeServerProjectDeviceId,
            normalizedWorkspacePath
          )
        : currentProject
          ? await workspaceSessionApi.startProjectCodeServer(currentProject.id)
          : null
      if (!session) {
        throw new Error('IDE session target is missing')
      }
      if (!session.url) {
        throw new Error('IDE session URL is missing')
      }
      await openExternalUrl(session.url, { target: 'system' })
    } catch (error) {
      console.error('Failed to start project IDE:', error)
      setIdeError(getStartFailedMessage(error))
    } finally {
      setIdeLoading(false)
    }
  }

  const handleOpenLocalWorkspace = async (
    opener: LocalWorkspaceOpenerId = defaultOpener ?? DEFAULT_LOCAL_WORKSPACE_OPENER_ID
  ) => {
    if (!localWorkspacePath || ideLoading || !localWorkspaceEnabled) return
    setIdeLoading(true)
    try {
      await openLocalWorkspace({
        opener,
        path: localWorkspacePath,
      })
      setPreferredWorkspaceOpener(localWorkspacePath, opener)
    } catch (error) {
      console.error('Failed to open local workspace:', error)
      const catalogOpener = catalog.find(item => item.id === opener)
      const fallbackOpener = LOCAL_WORKSPACE_OPENERS.find(item => item.id === opener)
      const label = catalogOpener
        ? localWorkspaceOpenerLabel(catalogOpener, t)
        : fallbackOpener
          ? localWorkspaceOpenerLabel(fallbackOpener, t)
          : opener
      setIdeError(workspaceOpenerErrorMessage(error, label, t))
      void refreshLocalWorkspaceOpeners()
    } finally {
      setIdeLoading(false)
    }
  }

  return (
    <>
      {canOpenCodeServer && localWorkspaceEnabled && (
        <div
          data-testid="local-workspace-titlebar-control"
          className={cn(
            'group inline-flex h-8 shrink-0 items-center overflow-hidden rounded-full border border-border bg-surface text-text-secondary shadow-sm transition-colors hover:border-text-secondary/40 keyboard:focus-within:ring-2 keyboard:focus-within:ring-focus/70',
            ideLoading && 'cursor-wait opacity-70'
          )}
        >
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="open-code-server-titlebar-button"
            onClick={() => void handleOpenLocalWorkspace()}
            disabled={ideLoading || (openerAvailability !== null && defaultOpener === null)}
            className={cn(
              'flex h-8 shrink-0 items-center gap-1.5 border-0 bg-transparent pl-2.5 pr-1 text-sm font-medium leading-[18px] text-text-primary transition-colors hover:bg-text-primary/[0.06] active:bg-text-primary/[0.10] focus-visible:outline-none disabled:cursor-wait',
              ideLoading && 'cursor-wait opacity-70'
            )}
            aria-label={t('workbench.open_project_ide_with', {
              opener: defaultOpenerLabel,
            })}
            tooltip={ideTitle}
          >
            {ideLoading ? (
              <Loader2 className="animate-spin" />
            ) : (
              <LocalWorkspaceOpenerIcon
                opener={defaultOpener ?? 'vscode'}
                iconDataUrl={defaultOpenerIconDataUrl}
                className="h-4 w-4"
              />
            )}
            <span data-testid="open-workspace-location-label" className="whitespace-nowrap">
              {t('workbench.open_workspace_location')}
            </span>
          </ControlButton>
          <Tooltip
            label={t('workbench.choose_project_ide')}
            side="bottom"
            align="end"
            testId="open-local-workspace-picker-button-tooltip"
          >
            <LocalWorkspaceOpenerPicker
              ariaLabel={t('workbench.choose_project_ide')}
              buttonTestId="open-local-workspace-picker-button"
              menuTestId="open-local-workspace-picker-menu"
              optionTestIdPrefix="open-local-workspace-option"
              disabled={ideLoading}
              buttonClassName={cn(
                'flex h-8 w-7 shrink-0 items-center justify-center border-0 bg-transparent p-0 text-text-secondary transition-colors hover:bg-text-primary/[0.06] hover:text-text-primary active:bg-text-primary/[0.10] data-[open]:bg-muted focus-visible:outline-none disabled:cursor-wait [&_svg]:h-4 [&_svg]:w-4 [&_svg]:stroke-[2]',
                ideLoading && 'cursor-wait opacity-70'
              )}
              catalog={catalog ?? []}
              currentOpener={defaultOpener}
              onManage={() => navigateTo('/settings/coding/openers')}
              onChooseOther={handleChooseOther}
              onOpen={refreshLocalWorkspaceOpeners}
              onSelect={handleOpenLocalWorkspace}
            />
          </Tooltip>
        </div>
      )}
      {canOpenCodeServer && !localWorkspaceEnabled && (
        <Tooltip
          label={ideTitle}
          side="bottom"
          align="end"
          testId="open-code-server-titlebar-button-tooltip"
        >
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="open-code-server-titlebar-button"
            data-workspace-path={normalizedWorkspacePath || undefined}
            onClick={() => void handleOpenCodeServer()}
            disabled={ideLoading || !codeServerEnabled}
            className={cn(
              DESKTOP_TOP_BAR_BUTTON_CLASS,
              !codeServerEnabled && 'cursor-not-allowed opacity-45',
              ideLoading && 'cursor-wait opacity-70'
            )}
            aria-label={t('workbench.open_project_ide')}
          >
            {ideLoading ? (
              <Loader2 className="animate-spin" />
            ) : (
              <LocalWorkspaceOpenerIcon
                opener="vscode"
                iconDataUrl={catalog?.find(opener => opener.id === 'vscode')?.iconDataUrl}
                className="h-[18px] w-[18px]"
              />
            )}
          </ControlButton>
        </Tooltip>
      )}
      {localWorkspaceEnabled && openerLoadError && (
        <div
          role="alert"
          data-testid="workspace-opener-load-error"
          className="flex max-w-72 items-center gap-1 text-xs text-destructive"
        >
          <Tooltip label={openerLoadError ?? ''} onlyWhenTruncated="not-full">
            <span className="min-w-0 truncate">{openerLoadError}</span>
          </Tooltip>
          <Tooltip
            label={t('workbench.workspace_openers_refresh')}
            side="bottom"
            align="end"
            testId="workspace-opener-load-error-retry-tooltip"
          >
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="workspace-opener-load-error-retry"
              aria-label={t('workbench.workspace_openers_refresh')}
              onClick={() => void refreshLocalWorkspaceOpeners()}
              className="shrink-0 rounded p-0.5 transition-colors hover:bg-text-primary/[0.06] focus-visible:outline-none"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </ControlButton>
          </Tooltip>
        </div>
      )}
      {ideError && <CodeServerErrorDialog message={ideError} onClose={() => setIdeError(null)} />}
    </>
  )
})

export function RightWorkspaceToggle({
  open,
  onToggle,
  className,
}: {
  open: boolean
  onToggle(): void
  className?: string
}) {
  const { t } = useTranslation('common')
  const rightPanelTitle = t('workbench.toggle_right_workspace_panel')
  return (
    <TitlebarTooltip
      label={rightPanelTitle}
      shortcut={getActiveKeybinding(TOGGLE_SIDE_PANEL_COMMAND) ?? 'Alt+Command+B'}
      align="end"
    >
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="toggle-right-workspace-panel-button"
        onClick={onToggle}
        className={cn(
          DESKTOP_TOP_BAR_BUTTON_CLASS,
          'disabled:opacity-50',
          open && 'bg-muted text-text-primary',
          className
        )}
        aria-label={rightPanelTitle}
        aria-pressed={open}
      >
        <PanelRight />
      </ControlButton>
    </TitlebarTooltip>
  )
}

interface WorkspacePanelTogglesProps {
  rightPanelOpen: boolean
  showRightPanelExpand?: boolean
  rightPanelExpanded: boolean
  bottomPanelOpen: boolean
  onToggleRightPanel: () => void
  onToggleRightPanelExpanded: () => void
  onToggleBottomPanel: () => void
}

export const WorkspacePanelToggles = memo(function WorkspacePanelToggles({
  rightPanelOpen,
  showRightPanelExpand = rightPanelOpen,
  rightPanelExpanded,
  bottomPanelOpen,
  onToggleRightPanel,
  onToggleRightPanelExpanded,
  onToggleBottomPanel,
}: WorkspacePanelTogglesProps) {
  const { t } = useTranslation('common')
  const bottomPanelTitle = t('workbench.toggle_bottom_workspace_panel')
  const rightPanelExpandedTitle = rightPanelExpanded
    ? t('workbench.restore_right_workspace_panel')
    : t('workbench.expand_right_workspace_panel')

  return (
    <>
      {showRightPanelExpand && (
        <TitlebarTooltip label={rightPanelExpandedTitle} align="end">
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="toggle-right-workspace-panel-expanded-button"
            onClick={onToggleRightPanelExpanded}
            className={cn(
              DESKTOP_TOP_BAR_BUTTON_CLASS,
              'disabled:opacity-50',
              rightPanelExpanded && 'bg-muted text-text-primary'
            )}
            aria-label={rightPanelExpandedTitle}
            aria-pressed={rightPanelExpanded}
          >
            {rightPanelExpanded ? <Minimize2 /> : <Maximize2 />}
          </ControlButton>
        </TitlebarTooltip>
      )}
      <TitlebarTooltip
        label={t('workbench.toggle_bottom_workspace_panel_visible', '切换底部面板显示')}
        shortcut={getActiveKeybinding(OPEN_TERMINAL_COMMAND) ?? 'Command+J'}
        align="end"
      >
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="toggle-bottom-workspace-panel-button"
          onClick={onToggleBottomPanel}
          className={cn(
            DESKTOP_TOP_BAR_BUTTON_CLASS,
            bottomPanelOpen && 'bg-muted text-text-primary'
          )}
          aria-label={bottomPanelTitle}
        >
          <PanelBottom />
        </ControlButton>
      </TitlebarTooltip>
      <RightWorkspaceToggle open={rightPanelOpen} onToggle={onToggleRightPanel} />
    </>
  )
})

function CodeServerErrorDialog({ message, onClose }: { message: string; onClose: () => void }) {
  const { t } = useTranslation('common')

  return (
    <div
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 px-4"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <DialogSurface
        kind="alertdialog"
        onClose={onClose}
        render={
          <div
            data-testid="code-server-error-dialog"
            className="w-full max-w-[420px] rounded-lg border border-border bg-popover p-5 shadow-[0_18px_50px_rgba(0,0,0,0.28)]"
            onClick={event => event.stopPropagation()}
          />
        }
      >
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-destructive/10 text-destructive wework:bg-red-500/10 wework:text-red-500">
            <AlertCircle className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-text-primary">
              {t('workbench.project_ide_start_failed_title')}
            </h2>
            <p className="mt-1.5 text-xs leading-5 text-text-secondary">{message}</p>
          </div>
        </div>
        <div className="mt-5 flex justify-end">
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="close-code-server-error-dialog-button"
            onClick={onClose}
            className="h-8 rounded-md bg-text-primary px-3 text-sm font-medium text-background hover:opacity-90"
          >
            {t('workbench.project_ide_error_close')}
          </ControlButton>
        </div>
      </DialogSurface>
    </div>
  )
}
