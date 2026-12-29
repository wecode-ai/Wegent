import { RemoteTerminal } from '@/components/layout/workspace-panels/WorkspacePanelViews'
import { useMemo } from 'react'
import { Terminal, X } from 'lucide-react'
import type { DeviceInfo, DeviceSessionResponse } from '@/types/devices'
import { createSettingsRemoteTerminalClientFactory } from '@/components/settings/settings-cloud-api'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useTranslation } from '@/hooks/useTranslation'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { deviceDisplayName } from './cloudWorkInventory'

export interface DeviceTerminal {
  device: DeviceInfo
  session: DeviceSessionResponse
}

export function DeviceTerminalPanel({
  terminal,
  onClose,
}: {
  terminal: DeviceTerminal
  onClose: () => void
}) {
  const { t } = useTranslation('common')
  const cloudConnection = useOptionalCloudConnection()
  const displayName = deviceDisplayName(terminal.device)
  const terminalSession = terminal.session
  const remoteTerminalClientFactory = useMemo(
    () =>
      cloudConnection.isConnected &&
      cloudConnection.socketBaseUrl &&
      cloudConnection.socketPath &&
      cloudConnection.token
        ? createSettingsRemoteTerminalClientFactory(cloudConnection)
        : null,
    [cloudConnection]
  )

  if (!remoteTerminalClientFactory) return null
  return (
    <section
      data-testid="settings-device-terminal-panel"
      className="mt-3 flex h-[360px] min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background"
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-4 w-4 shrink-0 text-text-secondary" />
          <span className="truncate text-sm font-medium text-text-primary">{displayName}</span>
          {terminalSession.path && (
            <span className="truncate text-xs text-text-muted">{terminalSession.path}</span>
          )}
        </div>
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="settings-device-terminal-close-button"
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-md text-text-secondary hover:bg-muted hover:text-text-primary"
          aria-label={t('workbench.cloud_work_close_terminal')}
        >
          <X className="h-4 w-4" />
        </ControlButton>
      </div>
      <div className="min-h-0 flex-1">
        <RemoteTerminal
          sessionId={terminalSession.session_id}
          clientFactory={remoteTerminalClientFactory}
          active
        />
      </div>
    </section>
  )
}
