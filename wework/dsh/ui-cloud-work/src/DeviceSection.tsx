import { DeviceManagementButton } from '@/features/device-management/DeviceManagementButton'
import { useProjectDeviceVisibility } from '@/features/cloud-devices/useProjectDeviceVisibility'
import { SettingsSwitch } from '@/components/settings/settings-ui'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { copyTextToClipboard } from '@/lib/clipboard'
import { ApiError } from '@/api/http'
import { ActionMenu } from '@/components/common/ActionMenu'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { CloudDeviceRestartProgress } from '@/features/cloud-devices/WorkbenchCloudDeviceRestarts'
import {
  cloudDeviceRestartKey,
  useCloudDeviceUpgradeReminder,
  useWorkbenchCloudDeviceRestarts,
} from '@/features/cloud-devices/useWorkbenchCloudDeviceRestarts'
import { useTranslation } from '@/hooks/useTranslation'
import {
  isCloudDevice,
  isDeviceInteractiveSessionEnabled,
  isRemoteDevice,
  supportsCloudLifecycleActions,
  supportsCloudSessions,
  supportsDeviceMetrics,
  supportsRemoteSessions,
} from '@/lib/device-capabilities'
import { openExternalUrl } from '@/lib/external-links'
import { isImeEnterEvent } from '@/lib/ime'
import { cn } from '@/lib/utils'
import type { DeviceInfo } from '@/types/devices'
import { deviceSurfaceExtension } from '@extensions/device-surface'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { DeleteIconButton } from '@wegent/collaboration/controls/DeleteIconButton'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  AlertCircle,
  FolderGit2,
  Cloud,
  Monitor,
  Server,
  Check,
  Code2,
  Copy,
  Info,
  Loader2,
  Pencil,
  RotateCcw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import type { ComponentType } from 'react'
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { DeviceActionButton } from './DeviceActionButton'
import { DeviceVersionBadge } from './DeviceVersionBadge'
import { createSettingsDeviceApi } from '@/components/settings/settings-cloud-api'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { DeviceTerminalPanel, type DeviceTerminal } from './DeviceTerminalPanel'
import { createDeviceSessionStarts } from './deviceSessionStarts'
import cloudArtwork from './cloud-device.webp'
import { deviceDisplayName } from './cloudWorkInventory'

const DeviceSurfaceDeviceAction = deviceSurfaceExtension.DeviceAction
const keepConnectionsSettingsOpen = () => undefined

export function StatusPill({
  dotOnly = false,
  status,
  compact,
  pendingLabel,
}: {
  dotOnly?: boolean
  compact: boolean
  status: DeviceInfo['status']
  pendingLabel: string | null
}) {
  const { t } = useTranslation('common')
  const isConnected = status === 'online' || status === 'busy'
  const label = pendingLabel
    ? pendingLabel
    : status === 'busy'
      ? t('workbench.connection_status_busy')
      : status === 'online'
        ? t('workbench.connection_status_online')
        : t('workbench.connection_status_offline')

  return (
    <span
      data-testid={compact && !dotOnly ? 'cloud-work-detail-status' : 'connection-device-status'}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs',
        !compact && 'rounded-full px-1.5 py-0.5',
        compact && !pendingLabel
          ? 'text-text-secondary'
          : pendingLabel
            ? 'bg-warning/10 text-warning wework:bg-amber-500/10 wework:text-amber-700 wework:dark:text-amber-400'
            : isConnected
              ? 'bg-primary/10 text-primary'
              : 'bg-muted text-text-muted'
      )}
    >
      {pendingLabel ? (
        <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      ) : (
        <span
          className={cn(
            'h-1.5 w-1.5 rounded-full',
            isConnected ? (compact ? 'bg-success' : 'bg-primary') : 'bg-text-muted'
          )}
          aria-hidden="true"
        />
      )}
      <span className={dotOnly ? 'sr-only' : undefined}>{label}</span>
    </span>
  )
}

function ConfirmDeleteDeviceDialog({
  device,
  loading,
  error,
  onCancel,
  onConfirm,
}: {
  device: DeviceInfo
  loading: boolean
  error: string | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation('common')
  const name = deviceDisplayName(device)
  const description = isCloudDevice(device)
    ? t('workbench.connection_delete_cloud_description', { name })
    : isRemoteDevice(device)
      ? t('workbench.connection_delete_remote_description', { name })
      : t('workbench.connection_delete_computer_description', { name })

  return (
    <ConfirmDialog
      open
      title={t('workbench.connection_delete_action')}
      description={
        <>
          {description}
          {error && (
            <span role="alert" className="mt-2 block text-destructive">
              {error}
            </span>
          )}
        </>
      }
      cancelLabel={t('workbench.cancel')}
      confirmLabel={t('workbench.connection_delete_confirm')}
      dialogTestId="confirm-delete-device-dialog"
      cancelTestId="cancel-delete-device-button"
      confirmTestId="confirm-delete-device-button"
      destructive
      pending={loading}
      onClose={onCancel}
      onConfirm={onConfirm}
    />
  )
}

const CLOUD_DEVICE_USERNAME = 'ubuntu'
const CLOUD_DEVICE_DEFAULT_PASSWORD = 'ubuntu'

interface CloudDeviceConnectionInfo {
  sandboxId: string
  deviceId: string
  username: string
  password: string
}

function getCloudDeviceConnectionInfo(device: DeviceInfo): CloudDeviceConnectionInfo {
  const cloudConfig = device.cloud_config || {}
  return {
    sandboxId: cloudConfig.sandboxId || '-',
    deviceId: cloudConfig.deviceId || device.device_id || '-',
    username: CLOUD_DEVICE_USERNAME,
    password:
      cloudConfig.ubuntuInitialPassword ||
      cloudConfig.ubuntuPassword ||
      CLOUD_DEVICE_DEFAULT_PASSWORD,
  }
}

function formatCloudDeviceConnectionInfo(info: CloudDeviceConnectionInfo): string {
  return [
    `Sandbox ID: ${info.sandboxId}`,
    `Device ID: ${info.deviceId}`,
    `Username: ${info.username}`,
    `Password: ${info.password}`,
  ].join('\n')
}

function CloudDeviceConnectionInfoDialog({
  device,
  onClose,
}: {
  device: DeviceInfo
  onClose: () => void
}) {
  const { t } = useTranslation('common')
  const [copyFailed, setCopyFailed] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const info = getCloudDeviceConnectionInfo(device)

  const copyValue = async (key: string, value: string) => {
    setCopyFailed(false)
    setCopiedKey(null)
    try {
      await copyTextToClipboard(value)
      setCopiedKey(key)
    } catch {
      setCopyFailed(true)
    }
  }

  const rows = [
    { key: 'sandbox-id', label: 'Sandbox ID', value: info.sandboxId },
    { key: 'device-id', label: 'Device ID', value: info.deviceId },
    { key: 'username', label: t('workbench.login_username'), value: info.username },
    { key: 'password', label: t('workbench.login_password'), value: info.password },
  ]

  return (
    <DialogSurface
      inline={false}
      onClose={onClose}
      onOutsidePress={onClose}
      render={
        <div
          aria-label={t('workbench.connection_info_action')}
          data-testid="connection-info-dialog"
          className="z-modal w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-2xl border border-border bg-popover p-5 shadow-xl"
        />
      }
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-text-secondary">
          <Info className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-text-primary">
            {t('workbench.connection_info_action')}
          </h2>
          <p className="mt-1.5 text-xs leading-5 text-text-secondary">
            {t('workbench.cloud_work_info_help')}
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-2">
        {rows.map(row => (
          <div
            key={row.key}
            className="flex items-center gap-3 rounded-md border border-border bg-background px-3 py-2"
          >
            <div className="w-20 shrink-0 text-xs text-text-secondary">{row.label}</div>
            <div className="min-w-0 flex-1 truncate font-mono text-xs text-text-primary">
              {row.value}
            </div>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`copy-connection-info-${row.key}`}
              onClick={() => copyValue(row.key, row.value)}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary"
            >
              <Copy className="h-3.5 w-3.5" />
              <span>
                {t(
                  copiedKey === row.key
                    ? 'workbench.remote_docker_copied'
                    : 'workbench.remote_docker_copy'
                )}
              </span>
            </ControlButton>
          </div>
        ))}
      </div>

      {copyFailed && (
        <p className="mt-3 text-sm text-destructive" role="alert">
          {t('workbench.cloud_work_copy_failed')}
        </p>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="connection-info-close"
          onClick={onClose}
          className="h-8 rounded-md px-3 text-sm text-text-secondary hover:bg-muted hover:text-text-primary"
        >
          {t('workbench.close_dialog')}
        </ControlButton>
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="copy-connection-info-all"
          onClick={() => copyValue('all', formatCloudDeviceConnectionInfo(info))}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-text-primary px-3 text-sm font-medium text-background hover:opacity-90"
        >
          <Copy className="h-3.5 w-3.5" />
          {t(
            copiedKey === 'all' ? 'workbench.remote_docker_copied' : 'workbench.cloud_work_copy_all'
          )}
        </ControlButton>
      </div>
    </DialogSurface>
  )
}

export function DeviceCard({
  device,
  onChanged,
  isCurrentComputer,
  visibility,
  onOpenTerminal,
  starts,
}: {
  starts: ReturnType<typeof createDeviceSessionStarts>
  onOpenTerminal?: (terminal: DeviceTerminal) => void
  visibility: ReturnType<typeof useProjectDeviceVisibility>
  device: DeviceInfo
  isCurrentComputer: boolean
  onChanged: (deletedRegistrationId?: number) => void | Promise<void>
}) {
  const { t } = useTranslation('common')
  const cloudConnection = useOptionalCloudConnection()
  const cloudRestarts = useWorkbenchCloudDeviceRestarts()
  const remindOnUse = useCloudDeviceUpgradeReminder()
  const [editing, setEditing] = useState(false)
  const [editName, setEditName] = useState(device.name)
  const [saving, setSaving] = useState(false)
  const [renameError, setRenameError] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [connectionInfoOpen, setConnectionInfoOpen] = useState(false)
  const [inlineTerminal, setInlineTerminal] = useState<DeviceTerminal | null>(null)
  const detail = Boolean(onOpenTerminal)
  const inputRef = useRef<HTMLInputElement>(null)
  useFocusRequest(inputRef, undefined, { enabled: editing, selectAll: true })
  const restart = cloudRestarts?.progress[cloudDeviceRestartKey(device)]
  const isRestartTarget = restart?.device.device_id === device.device_id
  const { device_id: deviceId } = device
  const session = useSyncExternalStore(
    useCallback(notify => starts.subscribe(deviceId, notify), [starts, deviceId]),
    () => starts.read(deviceId),
    () => starts.read(deviceId)
  )
  const sessionError = session.error
  const { apiBaseUrl, isConnected, serviceKey, token } = cloudConnection
  const metricsResource = useMemo(
    () =>
      createAsyncResource(
        `${serviceKey}:${deviceId}`,
        async signal => {
          await Promise.resolve()
          signal.throwIfAborted()
          return createSettingsDeviceApi({ apiBaseUrl, isConnected, token }).getMetrics(
            deviceId,
            signal
          )
        },
        {
          refreshOnSubscribe: true,
          refreshIntervalMs: 30_000,
          failure(error) {
            console.error('Failed to load device metrics:', error)
          },
        }
      ),
    [apiBaseUrl, deviceId, isConnected, serviceKey, token]
  )
  const metricsEnabled = isConnected && supportsDeviceMetrics(device) && device.status !== 'offline'
  const metricsSnapshot = useSyncExternalStore(
    metricsEnabled ? metricsResource.subscribe : subscribeIdleResource,
    metricsResource.getSnapshot,
    getIdleResourceSnapshot
  )

  const isOnline = device.status === 'online'
  const isCloud = isCloudDevice(device)
  const isRemote = isRemoteDevice(device)
  const DeviceIcon = isCloud ? Cloud : isRemote ? Server : Monitor
  const isRegisteredComputer = device.device_type === 'app' || device.device_type === 'local'
  const canDeleteOfflineDevice = !isCloud && !isCurrentComputer && device.status === 'offline'
  const canUseCloudSessions = supportsCloudSessions(device)
  const canUseRemoteSessions = supportsRemoteSessions(device)
  const canUseDeviceSessions = canUseCloudSessions || canUseRemoteSessions
  const terminalSessionEnabled = isDeviceInteractiveSessionEnabled(device, 'terminal')
  const codeServerSessionEnabled = isDeviceInteractiveSessionEnabled(device, 'codeServer')

  const startSession = (operation: 'terminal' | 'ide') => {
    if (
      !isOnline ||
      lifecyclePending ||
      !(operation === 'terminal' ? terminalSessionEnabled : codeServerSessionEnabled)
    )
      return
    void starts.run(
      deviceId,
      operation,
      async () => {
        remindOnUse?.(deviceId)
        if (operation === 'terminal') {
          const result = await createSettingsDeviceApi(cloudConnection).startTerminal(
            device.device_id
          )
          if (result.url) {
            await openExternalUrl(result.url)
            return
          }
          if (
            !cloudConnection.isConnected ||
            !cloudConnection.socketBaseUrl ||
            !cloudConnection.socketPath ||
            !cloudConnection.token
          ) {
            throw new Error(t('workbench.connection_session_start_failed'))
          }
          const openTerminal = onOpenTerminal ?? setInlineTerminal
          openTerminal({ device, session: result })

          return
        }
        const result = await createSettingsDeviceApi(cloudConnection).startCodeServer(
          device.device_id
        )
        if (!result.url) {
          throw new Error(t('workbench.connection_ide_url_missing'))
        }
        try {
          const opened = await openExternalUrl(result.url, { target: 'system' })
          if (!opened) {
            throw new Error('Unsupported IDE URL')
          }
        } catch (error) {
          console.error('Failed to open device IDE in the system browser:', error)
          throw new Error(t('workbench.connection_ide_open_failed'), { cause: error })
        }
      },
      t('workbench.connection_session_start_failed')
    )
  }
  const handleStartEdit = () => {
    setEditName(displayName)
    setRenameError(false)
    setEditing(true)
  }

  const handleCancelEdit = () => {
    setEditing(false)
  }

  const handleSaveEdit = async () => {
    const trimmed = editName.trim()
    if (!trimmed || saving) return
    if (trimmed === displayName) {
      handleCancelEdit()
      return
    }
    setSaving(true)
    setRenameError(false)
    try {
      await createSettingsDeviceApi(cloudConnection).renameDevice(deviceId, trimmed)
    } catch (error) {
      console.error('Failed to rename device:', error)
      setRenameError(true)
      setSaving(false)
      return
    }
    try {
      await onChanged()
    } catch (error) {
      console.warn('Failed to refresh devices after renaming:', error)
    } finally {
      setEditing(false)
      setSaving(false)
    }
  }

  const handleDeleteDevice = async () => {
    setDeleting(true)
    setDeleteError(null)
    try {
      const deviceApi = createSettingsDeviceApi(cloudConnection)
      if (isCloud) {
        await deviceApi.deleteCloudDevice(device.device_id)
      } else {
        await deviceApi.deleteOfflineDeviceRegistration(device.id)
      }
    } catch (e) {
      setDeleteError(
        e instanceof ApiError && e.status === 409
          ? t('workbench.connection_delete_busy')
          : t('workbench.connection_delete_failed')
      )
      setDeleting(false)
      return
    }
    setConfirmDelete(false)
    try {
      await onChanged(isRegisteredComputer ? device.id : undefined)
    } catch (error) {
      console.warn('Failed to refresh devices after deletion:', error)
    } finally {
      setDeleting(false)
    }
  }

  const openDeleteDialog = () => {
    setDeleteError(null)
    setConfirmDelete(true)
  }

  const openConnectionInfo = () => {
    setConnectionInfoOpen(true)
  }

  const metrics =
    metricsEnabled && metricsSnapshot.status !== 'error' ? (metricsSnapshot.data ?? null) : null
  const displayName = deviceDisplayName(device)
  const [savingVisibility, setSavingVisibility] = useState(false)
  const [visibilityError, setVisibilityError] = useState(false)
  const canUseCloudLifecycleActions = supportsCloudLifecycleActions(device)
  const lifecyclePending = isCloudDevice(device) && cloudRestarts?.isRestarting(device)
  const requestRestart = () => cloudRestarts?.requestRestart([device])
  const lifecyclePendingLabel = lifecyclePending
    ? t('workbench.connection_status_restarting')
    : null

  const nameField = editing ? (
    <div className="flex min-w-0 items-center gap-1">
      <ControlInput
        ref={inputRef}
        data-testid={`connection-rename-input-${deviceId}`}
        aria-label={t('workbench.connection_device_name')}
        maxLength={100}
        type="text"
        value={editName}
        onChange={e => setEditName(e.target.value)}
        onKeyDown={e => {
          if (isImeEnterEvent(e)) return
          if (e.key === 'Enter') handleSaveEdit()
          if (e.key === 'Escape' && !saving) handleCancelEdit()
        }}
        disabled={saving}
        className="h-11 w-48 min-w-0 rounded border border-primary bg-background px-1.5 text-sm text-text-primary focus-visible:ring-1 focus-visible:ring-primary md:h-8"
      />
      <ControlButton
        variant="unstyled"
        type="button"
        onClick={handleSaveEdit}
        disabled={saving || !editName.trim()}
        data-testid={`connection-rename-save-${deviceId}`}
        aria-label={t('common.save')}
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded text-text-primary hover:bg-muted disabled:opacity-50 md:h-8 md:w-8"
      >
        <Check className="h-3.5 w-3.5" />
      </ControlButton>
      <ControlButton
        variant="unstyled"
        type="button"
        onClick={handleCancelEdit}
        disabled={saving}
        data-testid={`connection-rename-cancel-${deviceId}`}
        aria-label={t('common.cancel')}
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-muted disabled:opacity-50 md:h-8 md:w-8"
      >
        <X className="h-3.5 w-3.5" />
      </ControlButton>
    </div>
  ) : (
    <div className="flex min-w-0 items-center gap-1">
      {detail ? (
        <h2 className="min-w-0 break-words text-heading-md font-medium">{displayName}</h2>
      ) : (
        <Tooltip label={displayName} onlyWhenTruncated="not-full">
          <h3 className="truncate text-sm font-semibold">{displayName}</h3>
        </Tooltip>
      )}
      <ControlButton
        variant="unstyled"
        type="button"
        onClick={handleStartEdit}
        data-testid={`connection-rename-button-${deviceId}`}
        aria-label={t('workbench.connection_rename_action')}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-muted hover:text-text-primary md:size-8"
      >
        <Pencil className="h-3 w-3" />
      </ControlButton>
    </div>
  )
  const metadata = (
    <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
      <StatusPill compact={detail} status={device.status} pendingLabel={lifecyclePendingLabel} />
      {isCurrentComputer && <span>{t('workbench.cloud_work_this_computer')}</span>}
      {detail && isRemote && device.remote_config?.provider === 'docker' && <span>Docker</span>}
      <DeviceVersionBadge
        compact={detail}
        device={device}
        disabled={lifecyclePending || !isOnline}
        onRestart={requestRestart}
      />
    </div>
  )
  const actions = (
    <div className="flex flex-wrap items-center gap-2 empty:hidden">
      <DeviceManagementButton registration={device} />
      {canUseDeviceSessions && (
        <DeviceActionButton
          testId={`connection-terminal-button-${device.device_id}`}
          icon={Terminal}
          label={t('workbench.cloud_work_terminal')}
          onClick={() => startSession('terminal')}
          disabled={lifecyclePending || !isOnline || !terminalSessionEnabled || session.terminal}
          title={
            !terminalSessionEnabled
              ? t('workbench.project_terminal_unavailable_tooltip')
              : undefined
          }
        />
      )}
      {canUseDeviceSessions && (
        <>
          <DeviceActionButton
            testId={`connection-code-server-button-${device.device_id}`}
            icon={Code2}
            label="IDE"
            onClick={() => startSession('ide')}
            disabled={lifecyclePending || !isOnline || !codeServerSessionEnabled || session.ide}
            title={
              !codeServerSessionEnabled ? t('workbench.project_ide_unavailable_tooltip') : undefined
            }
          />
          {deviceSurfaceExtension.available && deviceSurfaceExtension.supportsDevice(device) && (
            <DeviceSurfaceDeviceAction
              deviceId={device.device_id}
              disabled={lifecyclePending || !isOnline}
              onOpened={keepConnectionsSettingsOpen}
            />
          )}
        </>
      )}
      {canUseCloudLifecycleActions && (
        <ActionMenu
          testId={`connection-more-button-${device.device_id}`}
          menuTestId={`connection-more-menu-${device.device_id}`}
          ariaLabel={t('workbench.connection_more_actions')}
          placement="bottom-end"
          disabled={lifecyclePending || deleting}
          triggerClassName="inline-flex h-11 w-11 md:h-8 md:w-8 items-center justify-center rounded-md border border-border bg-background text-text-secondary hover:bg-muted hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
          items={[
            {
              testId: `connection-info-menu-item-${device.device_id}`,
              label: t('workbench.connection_info_action'),
              icon: Info,
              onSelect: openConnectionInfo,
            },
            {
              testId: `connection-restart-menu-item-${device.device_id}`,
              label: t('workbench.connection_restart_action'),
              icon: RotateCcw,
              onSelect: requestRestart,
            },
            {
              testId: `connection-delete-menu-item-${device.device_id}`,
              label: t('workbench.connection_delete_action'),
              icon: Trash2,
              danger: true,
              onSelect: openDeleteDialog,
            },
          ]}
        />
      )}
      {canDeleteOfflineDevice && (
        <DeleteIconButton
          type="button"
          density="compact"
          data-testid={`connection-delete-button-${device.device_id}`}
          aria-label={t('workbench.connection_delete_action')}
          onClick={openDeleteDialog}
          disabled={deleting}
        />
      )}
    </div>
  )
  const visibilityControl = !isCurrentComputer && (
    <div className={detail ? 'border-t border-border pt-3' : 'mt-2 w-full'}>
      <label className="flex min-h-11 items-center gap-3 text-sm md:min-h-8">
        {detail && <FolderGit2 className="size-4 shrink-0 text-text-secondary" aria-hidden />}
        <span className="flex-1">{t('workbench.show_device_projects')}</span>
        <SettingsSwitch
          data-testid={`show-device-projects-${deviceId}`}
          aria-label={t('workbench.show_named_device_projects', { name: displayName })}
          checked={!visibility.hidden.has(deviceId)}
          disabled={savingVisibility}
          onCheckedChange={async visible => {
            setSavingVisibility(true)
            setVisibilityError(false)
            try {
              await visibility.setVisible(deviceId, visible)
            } catch {
              setVisibilityError(true)
            } finally {
              setSavingVisibility(false)
            }
          }}
        />
      </label>
      {visibilityError && (
        <p role="alert" className="text-sm text-destructive">
          {t('workbench.show_device_projects_failed')}
        </p>
      )}
    </div>
  )
  const metricsPanel = supportsDeviceMetrics(device) && (
    <div className={detail ? 'border-t border-border pt-5' : 'mt-3 border-t border-border pt-3'}>
      {detail && (
        <h3 className="mb-3 text-sm font-medium">{t('workbench.cloud_work_resources')}</h3>
      )}
      <div
        data-testid={'connection-device-metrics-' + deviceId}
        className="grid grid-cols-3 gap-3 md:gap-5"
      >
        {[
          { key: 'cpu', label: 'CPU', value: metrics?.cpu_usage },
          {
            key: 'memory',
            label: t('workbench.cloud_work_memory'),
            value: metrics?.memory_usage,
          },
          { key: 'disk', label: t('workbench.cloud_work_disk'), value: metrics?.disk_usage },
        ].map(metric => {
          const value =
            typeof metric.value === 'number'
              ? Math.min(100, Math.max(0, Math.round(metric.value)))
              : null
          return (
            <div key={metric.key} className="min-w-0">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-text-secondary">{metric.label}</span>
                <span
                  data-testid={`connection-device-metric-${metric.key}-${device.device_id}`}
                  className="tabular-nums text-text-primary"
                >
                  {value === null ? '-' : `${value}%`}
                </span>
              </div>
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    'h-full rounded-full transition-[width] motion-reduce:transition-none',
                    !detail
                      ? 'bg-text-secondary'
                      : metric.key === 'cpu'
                        ? 'bg-blue-500/80'
                        : metric.key === 'memory'
                          ? 'bg-indigo-400'
                          : 'bg-sky-500/80'
                  )}
                  style={{ width: `${value ?? 0}%` }}
                />
              </div>
            </div>
          )
        })}
      </div>
      {metricsEnabled && metricsSnapshot.status === 'error' && (
        <div
          role="alert"
          className="mt-2 flex items-center justify-between gap-2 text-xs text-destructive"
        >
          {t('workbench.cloud_work_metrics_error')}
          <ControlButton
            variant="outline"
            size="sm"
            data-testid={'connection-metrics-retry-' + deviceId}
            onClick={() => void metricsResource.reload()}
          >
            {t('workbench.retry')}
          </ControlButton>
        </div>
      )}
    </div>
  )
  const feedback = (
    <>
      {editing && renameError && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {t('workbench.connection_rename_failed')}
        </p>
      )}
      {isRemote && device.status !== 'offline' && device.update_available && (
        <p
          data-testid={`connection-remote-upgrade-hint-${device.device_id}`}
          className="mt-2 text-xs text-text-secondary"
        >
          {t('workbench.connection_remote_upgrade_hint')}
        </p>
      )}
      {isRestartTarget && <CloudDeviceRestartProgress device={device} />}
      {sessionError && (
        <div
          data-testid={`connection-session-error-${device.device_id}`}
          className="mt-3 flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive wework:bg-red-500/10 wework:text-red-500"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{sessionError}</span>
        </div>
      )}
    </>
  )
  return (
    <>
      {detail ? (
        <section
          data-testid={'cloud-work-detail-' + deviceId}
          className="flex min-w-0 flex-col justify-between gap-5 overflow-y-auto p-4 [contain:size] [scrollbar-gutter:stable] md:p-6 lg:px-8"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              {nameField}
              {metadata}
              <div className="pt-3 empty:hidden">{actions}</div>
            </div>
            {isCloud ? (
              <img
                src={cloudArtwork}
                alt=""
                className="aspect-square w-1/4 max-w-36 shrink-0 object-contain"
              />
            ) : (
              <div className="grid aspect-square w-1/5 max-w-24 shrink-0 place-items-center rounded-3xl bg-muted/60 text-text-secondary">
                <DeviceIcon strokeWidth={1.3} aria-hidden className="size-1/2" />
              </div>
            )}
          </div>
          {feedback}
          {device.status === 'offline' && !lifecyclePending ? (
            <p className="rounded-xl bg-surface p-4 text-sm text-text-secondary">
              {t('workbench.cloud_work_disconnected')}
            </p>
          ) : (
            metricsPanel || (
              <dl className="space-y-3 border-t border-border pt-5 text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-text-secondary">{t('workbench.cloud_work_device_id')}</dt>
                  <dd className="min-w-0 select-text break-all">{deviceId}</dd>
                </div>
                {device.client_ip && (
                  <div className="flex flex-wrap justify-between gap-2">
                    <dt className="text-text-secondary">IP</dt>
                    <dd className="select-text break-all">{device.client_ip}</dd>
                  </div>
                )}
              </dl>
            )
          )}
          {visibilityControl}
        </section>
      ) : (
        <div
          data-testid={'connection-device-' + deviceId}
          className="rounded-lg border border-border bg-background p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {nameField}
              {metadata}
            </div>
            {actions}
          </div>
          {visibilityControl}
          {feedback}
          {metricsPanel}
        </div>
      )}
      {inlineTerminal && (
        <DeviceTerminalPanel terminal={inlineTerminal} onClose={() => setInlineTerminal(null)} />
      )}

      {confirmDelete && (
        <ConfirmDeleteDeviceDialog
          device={device}
          loading={deleting}
          error={deleteError}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={handleDeleteDevice}
        />
      )}
      {connectionInfoOpen && (
        <CloudDeviceConnectionInfoDialog
          device={device}
          onClose={() => setConnectionInfoOpen(false)}
        />
      )}
    </>
  )
}

export function DeviceSection({
  title,
  devices,
  onChanged,
  icon: Icon,
}: {
  title: string
  devices: DeviceInfo[]
  onChanged: (deletedRegistrationId?: number) => void | Promise<void>
  icon: ComponentType<{ className?: string }>
}) {
  const visibility = useProjectDeviceVisibility()
  const [starts] = useState(createDeviceSessionStarts)
  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-text-secondary">
          <Icon className="h-3.5 w-3.5" />
          <h2 className="text-sm font-medium">{title}</h2>
          <span className="text-xs text-text-muted">({devices.length})</span>
        </div>
      </div>
      <div className="space-y-3">
        {devices.map(device => (
          <DeviceCard
            starts={starts}
            visibility={visibility}
            key={device.device_id}
            device={device}
            onChanged={onChanged}
            isCurrentComputer={false}
          />
        ))}
      </div>
    </section>
  )
}
