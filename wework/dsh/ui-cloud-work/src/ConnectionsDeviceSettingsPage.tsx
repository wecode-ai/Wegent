import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbenchCloudDeviceRestarts } from '@/features/cloud-devices/useWorkbenchCloudDeviceRestarts'
import { WorkbenchCloudDeviceRestarts } from '@/features/cloud-devices/WorkbenchCloudDeviceRestarts'
import { DshSettingsSectionSurface } from '@/features/dsh-runtime/DshSettingsSectionSurface'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { isClaudeCodeDevice, isCloudDevice, isRemoteDevice } from '@/lib/device-capabilities'
import { isElectronRuntime } from '@/lib/runtime-environment'
import type { UnifiedModel } from '@/types/api'
import type { DeviceInfo } from '@/types/devices'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Cloud, Code2, LogOut, Plus, Server } from 'lucide-react'
import { useContext, useMemo, useState, useSyncExternalStore } from 'react'
import { AddCloudDeviceDialog } from '@/components/settings/AddCloudDeviceDialog'
import { ConnectorConnectionsSection } from './ConnectorConnectionsSection'
import { DefaultRunnerSetting } from '@/components/settings/DefaultRunnerSetting'
import { DeviceGitSyncSection } from './DeviceGitSyncSection'
import { DeviceSection } from './DeviceSection'
import { RemoteTaskAccessSetting } from './RemoteTaskAccessSetting'
import { type CloudSettingsConnection } from '@/components/settings/settings-cloud-api'
import {
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
} from '@/components/settings/settings-ui'
import { createSettingsDeviceCollection } from './settingsDeviceCollection'
import { useSettingsCloudModels } from '@/components/settings/useSettingsCloudModels'

function cloudHostLabel(value?: string | null): string {
  if (!value) return '-'
  try {
    return new URL(value).host
  } catch {
    return value
  }
}

function modelLabel(model: UnifiedModel): string {
  return model.displayName || model.name
}
function modelMeta(model: UnifiedModel): string {
  return [model.provider, model.runtime?.family, model.type].filter(Boolean).join(' · ')
}
function ConnectionCloudModelsSection({
  cloudConnection,
}: {
  cloudConnection: CloudSettingsConnection
}) {
  const { t } = useTranslation('common')
  const { snapshot } = useSettingsCloudModels(cloudConnection)
  const models = snapshot.data ?? []
  const loading = !snapshot.settled
  const error = snapshot.status === 'error'

  return (
    <section
      data-testid="cloud-models-section"
      className="rounded-lg border border-border bg-background p-5"
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-text-primary">
            {t('workbench.cloud_models_title', '云端模型')}
          </h2>
          <p className="mt-1 text-xs leading-5 text-text-secondary">
            {t(
              'workbench.cloud_models_desc',
              '服务端模型会和本机 Codex 模型一起出现在工作台模型选择器里。'
            )}
          </p>
        </div>
        {!loading && (
          <span className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-xs text-text-secondary">
            {models.length}
          </span>
        )}
      </div>

      {loading ? (
        <div className="py-6 text-sm text-text-secondary">
          {t('workbench.cloud_models_loading', '正在加载云端模型...')}
        </div>
      ) : error ? (
        <div className="rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2 text-sm text-destructive wework:border-red-500/20 wework:bg-red-500/10 wework:text-red-500">
          {t('workbench.cloud_models_error', '云端模型加载失败')}
        </div>
      ) : models.length === 0 ? (
        <div className="py-6 text-sm text-text-secondary">
          {t('workbench.cloud_models_empty', '暂无云端模型')}
        </div>
      ) : (
        <div className="grid gap-2">
          {models.slice(0, 8).map(model => (
            <div
              key={`${model.type}:${model.name}:${model.namespace ?? ''}`}
              className="flex min-h-11 items-center gap-3 rounded-lg border border-border bg-background px-3 py-2"
            >
              <Code2 className="h-4 w-4 shrink-0 text-text-secondary" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-text-primary">
                  {modelLabel(model)}
                </div>
                <div className="truncate text-xs text-text-secondary">
                  {modelMeta(model) || model.name}
                </div>
              </div>
              {model.isActive === false && (
                <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-text-muted">
                  {t('workbench.plugin_detail_disabled', '已停用')}
                </span>
              )}
            </div>
          ))}
          {models.length > 8 && (
            <div className="px-1 pt-1 text-xs text-text-secondary">
              {t('workbench.cloud_models_more', {
                defaultValue: '还有 {{count}} 个模型',
                count: models.length - 8,
              })}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export default function ConnectionsDeviceSettingsPage({
  autoOpenAddCloudDeviceDialog = false,
  showHeader = true,
}: {
  autoOpenAddCloudDeviceDialog?: boolean
  showHeader?: boolean
}) {
  const { t } = useTranslation('common')
  const cloudConnection = useOptionalCloudConnection()
  const disconnecting = cloudConnection.status === 'disconnecting'
  const disconnectFailed = cloudConnection.status === 'disconnect_failed'
  const cloudRestarts = useWorkbenchCloudDeviceRestarts()
  const collection = useMemo(
    () => createSettingsDeviceCollection(cloudConnection),
    [cloudConnection]
  )
  const deviceSnapshot = useSyncExternalStore(
    collection.subscribe,
    collection.getSnapshot,
    collection.getServerSnapshot
  )
  const allDevices = deviceSnapshot.data ?? []
  const loading = !deviceSnapshot.settled
  const [connectDialogOpen, setConnectDialogOpen] = useState(false)
  const [addDialogOpen, setAddDialogOpen] = useState(autoOpenAddCloudDeviceDialog)
  const [creatingRequested, setCreating] = useState(false)
  const refreshDevices = collection.reload
  const refreshWorkbenchDevices = useContext(WorkbenchContext)?.refreshDevices
  const handleDeviceChanged = (discoveredDevices?: DeviceInfo[]) => {
    if (refreshWorkbenchDevices) {
      void Promise.resolve()
        .then(() => refreshWorkbenchDevices({ cloudOnly: true }))
        .catch(error =>
          console.warn('[Wework] Failed to refresh workbench devices after a change.', error)
        )
    }
    if (discoveredDevices) {
      collection.update(discoveredDevices)
      return
    }
    return refreshDevices()
  }
  const devices = allDevices.filter(isClaudeCodeDevice)
  const cloudDevices = devices.filter(isCloudDevice)
  const remoteDevices = devices.filter(isRemoteDevice)
  const connectionDevices = [...cloudDevices, ...remoteDevices]
  if (creatingRequested && cloudDevices.length > 0) setCreating(false)
  const creating = creatingRequested && cloudDevices.length === 0
  const cloudDeviceCount = allDevices.filter(
    device => isCloudDevice(device) || isRemoteDevice(device)
  ).length
  useWindowEvent(
    'focus',
    () => {
      void refreshDevices()
    },
    { enabled: cloudConnection.isConnected }
  )

  const content = (
    <>
      <SettingsPage data-testid="connections-device-settings-page">
        {showHeader ? (
          <SettingsPageHeader title={t('workbench.connections_title', '云端连接')} />
        ) : null}

        <SettingsGroup className="rounded-xl !bg-background">
          {cloudConnection.isConnected ? (
            <SettingsRow
              data-testid="cloud-connection-status-card"
              label={t('workbench.cloud_connection_status_connected', '已连接云端')}
              description={
                <div className="flex flex-wrap gap-x-4 gap-y-1 break-words">
                  <span>
                    {t('workbench.cloud_connection_host', '当前域名')}:{' '}
                    {cloudHostLabel(cloudConnection.backendUrl)}
                  </span>
                  <span>
                    {t('workbench.cloud_connection_user', '云端用户')}:{' '}
                    {cloudConnection.user?.user_name ?? '-'}
                  </span>
                  <span>
                    {t('workbench.cloud_connection_devices')}:{' '}
                    <span data-testid="cloud-connection-device-count">{cloudDeviceCount}</span>
                  </span>
                </div>
              }
            >
              <ControlButton
                variant="outline"
                size="sm"
                type="button"
                data-testid="settings-cloud-disconnect-button"
                onClick={() => void cloudConnection.disconnect()}
                className="min-h-11 md:min-h-8"
              >
                <LogOut className="h-4 w-4" />
                {t('workbench.cloud_connection_disconnect', '断开连接')}
              </ControlButton>
            </SettingsRow>
          ) : (
            <>
              {disconnecting || disconnectFailed ? (
                <SettingsRow
                  data-testid="cloud-connection-status-card"
                  label={t(
                    disconnecting
                      ? 'workbench.cloud_connection_disconnecting'
                      : 'workbench.cloud_connection_disconnect_failed'
                  )}
                  description={
                    disconnectFailed ? (
                      <span role="alert">
                        {t('workbench.cloud_connection_disconnect_failed_desc')}
                      </span>
                    ) : undefined
                  }
                >
                  <ControlButton
                    variant="outline"
                    size="sm"
                    type="button"
                    data-testid="settings-cloud-disconnect-button"
                    disabled={disconnecting}
                    onClick={() => void cloudConnection.disconnect()}
                    className="min-h-11 md:min-h-8"
                  >
                    <LogOut className="h-4 w-4" />
                    {t(
                      disconnectFailed
                        ? 'workbench.cloud_connection_disconnect_retry'
                        : 'workbench.cloud_connection_disconnect'
                    )}
                  </ControlButton>
                </SettingsRow>
              ) : (
                <SettingsRow
                  label={t('workbench.cloud_connection_local_mode')}
                  description={t('workbench.cloud_connection_local_mode_desc')}
                />
              )}
              {!disconnecting && (
                <SettingsRow
                  label={t('workbench.cloud_connection_cloud_features')}
                  description={t('workbench.cloud_connection_cloud_features_desc')}
                >
                  <ControlButton
                    variant="primary"
                    size="sm"
                    type="button"
                    data-testid="settings-cloud-connect-button"
                    onClick={() => setConnectDialogOpen(true)}
                    className="min-h-11 md:min-h-8"
                  >
                    {t('workbench.cloud_connection_title')}
                  </ControlButton>
                </SettingsRow>
              )}
            </>
          )}
          <DefaultRunnerSetting />
        </SettingsGroup>

        {isElectronRuntime() ? <RemoteTaskAccessSetting /> : null}
        <div className={cloudConnection.isConnected ? 'mt-6 space-y-5' : undefined}>
          <DshSettingsSectionSurface page="connections" />

          {cloudConnection.isConnected && (
            <>
              <ConnectionCloudModelsSection cloudConnection={cloudConnection} />

              <ConnectorConnectionsSection
                apiBaseUrl={cloudConnection.apiBaseUrl ?? null}
                token={cloudConnection.token}
              />

              <div className="rounded-lg border border-border bg-background p-5">
                <div className="mb-4 flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-text-primary">
                    {t('workbench.connections_authorized_devices', '云端设备')}
                  </h2>
                  {!loading && (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid="connection-add-device-button"
                      onClick={() => setAddDialogOpen(true)}
                      disabled={creating}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-surface px-3 text-sm text-text-primary hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Plus className="h-4 w-4" />
                      {t('workbench.connection_add', '添加')}
                    </ControlButton>
                  )}
                </div>

                <div className="space-y-5">
                  {creating && (
                    <div className="flex items-center gap-2 rounded-lg bg-surface px-3 py-2.5 text-xs text-text-secondary">
                      <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-text-secondary" />
                      云设备创建中，初始化约需 2-3 分钟，完成后将自动出现在列表中
                    </div>
                  )}
                  {deviceSnapshot.status === 'error' && (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-3 rounded-lg border border-destructive/20 px-3 py-2 text-sm text-destructive"
                    >
                      <span>
                        {deviceSnapshot.error instanceof Error
                          ? deviceSnapshot.error.message
                          : t('workbench.load_failed')}
                      </span>
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        data-testid="connection-devices-retry"
                        onClick={() => void refreshDevices()}
                        className="shrink-0 rounded-md px-2 py-1 hover:bg-muted"
                      >
                        {t('workbench.retry')}
                      </ControlButton>
                    </div>
                  )}
                  {loading ? (
                    <div className="py-8 text-center text-sm text-text-secondary">
                      {t('common.loading', '加载中...')}
                    </div>
                  ) : deviceSnapshot.data === undefined ? null : connectionDevices.length === 0 ? (
                    <div className="py-8 text-center text-sm text-text-secondary">
                      {t('workbench.connection_empty_devices')}
                    </div>
                  ) : (
                    <>
                      {cloudDevices.length > 0 && (
                        <DeviceSection
                          title={t('workbench.connection_cloud_devices', '云设备')}
                          devices={cloudDevices}
                          icon={Cloud}
                          onChanged={() => handleDeviceChanged()}
                        />
                      )}
                      {remoteDevices.length > 0 && (
                        <DeviceSection
                          title={t('workbench.connection_remote_devices', '远程设备')}
                          devices={remoteDevices}
                          icon={Server}
                          onChanged={() => handleDeviceChanged()}
                        />
                      )}
                    </>
                  )}
                </div>
              </div>

              <DeviceGitSyncSection
                devices={devices}
                devicesLoading={loading}
                onRefreshDevices={refreshDevices}
              />
            </>
          )}
        </div>
      </SettingsPage>

      {!cloudConnection.isConnected && connectDialogOpen && (
        <CloudConnectionDialog
          open
          onlineCloudDeviceCount={0}
          onClose={() => setConnectDialogOpen(false)}
          onOpenSettings={() => undefined}
        />
      )}
      {cloudConnection.isConnected && (
        <AddCloudDeviceDialog
          open={addDialogOpen}
          hasCloudDevice={cloudDevices.length > 0 || creating}
          cloudConnection={cloudConnection}
          onClose={() => setAddDialogOpen(false)}
          onCreated={handleDeviceChanged}
          onCreatingChange={setCreating}
        />
      )}
    </>
  )

  return !cloudConnection.isConnected || cloudRestarts ? (
    content
  ) : (
    <WorkbenchCloudDeviceRestarts devices={allDevices} refreshDevices={refreshDevices}>
      {content}
    </WorkbenchCloudDeviceRestarts>
  )
}
