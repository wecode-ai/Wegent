import { RemoteTerminal } from '@/components/layout/workspace-panels/WorkspacePanelViews'
import { useCallback, useMemo, useRef } from 'react'
import { Terminal, X } from 'lucide-react'
import type { DeviceInfo, DeviceSessionResponse } from '@/types/devices'
import { createSettingsRemoteTerminalClientFactory } from '@/components/settings/settings-cloud-api'
import { closeRemoteTerminal } from '@/lib/remote-terminal-socket'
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
  const { isConnected, socketBaseUrl, socketPath, token } = cloudConnection
  const client = useMemo(() => {
    if (!isConnected || !socketBaseUrl || !socketPath || !token) return null
    const createClient = createSettingsRemoteTerminalClientFactory({
      isConnected,
      socketBaseUrl,
      socketPath,
      token,
    })
    return createClient(terminalSession.session_id)
  }, [isConnected, socketBaseUrl, socketPath, token, terminalSession.session_id])
  const mountedClient = useRef<typeof client>(null)
  const bind = useCallback(
    (element: HTMLElement | null) => {
      if (!element || !client) return
      mountedClient.current = client
      return () => {
        mountedClient.current = null
        // A synchronous React ref replay keeps the same session.
        queueMicrotask(() => {
          if (mountedClient.current !== client) closeRemoteTerminal(client)
        })
      }
    },
    [client]
  )

  if (!client) return null
  return (
    <section
      ref={bind}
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
        <RemoteTerminal sessionId={terminalSession.session_id} client={client} active />
      </div>
    </section>
  )
}
