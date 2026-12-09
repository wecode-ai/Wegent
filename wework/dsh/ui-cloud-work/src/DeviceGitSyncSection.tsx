import { ApiError } from '@/api/http'
import { Button } from '@/components/ui/button'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useTranslation } from '@/hooks/useTranslation'
import { openExternalUrl } from '@/lib/external-links'
import { gitAccountSettingsUrl } from '@/lib/git-access'
import type { DeviceInfo } from '@/types/devices'
import type { DeviceGitAccountSyncResult } from '@/types/gitCredentials'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { AlertTriangle, Cloud, Loader2, RefreshCw, ShieldCheck } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  createSettingsDeviceApi,
  type CloudSettingsConnection,
} from '@/components/settings/settings-cloud-api'

interface DeviceGitSyncSectionProps {
  devices?: DeviceInfo[]
  devicesLoading?: boolean
  onRefreshDevices?: () => Promise<unknown>
}

function httpErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : null
}

function syncLoadErrorMessage(t: ReturnType<typeof useTranslation>['t'], error: unknown): string {
  const status = httpErrorStatus(error)
  if (status === 401) {
    return t(
      'workbench.git_device_sync_login_expired',
      'Wegent 云端登录已失效，请在“云端连接”中重新连接后重试。'
    )
  }
  if (status === 404) {
    return t(
      'workbench.git_device_sync_backend_unsupported',
      '当前 Wegent Backend 不支持设备 Git 配置同步，请更新服务后重试。'
    )
  }
  return error instanceof Error && error.message
    ? error.message
    : t('workbench.git_device_sync_load_failed', '读取设备 Git 配置失败')
}

function syncApplyErrorMessage(t: ReturnType<typeof useTranslation>['t'], error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.errorCode) {
      case 'git_not_found':
        return t('workbench.git_device_sync_git_missing')
      case 'invalid_workbench_home':
      case 'credential_directory_invalid':
      case 'credential_directory_unwritable':
      case 'legacy_credentials_unmanaged':
        return t('workbench.git_device_sync_directory_error')
      case 'git_config_failed':
        return t('workbench.git_device_sync_git_config_error')
      case 'profile_update_failed':
        return t('workbench.git_device_sync_profile_error')
      case 'sync_in_progress':
        return t('workbench.git_device_sync_in_progress')
      case 'git_sync_result_unconfirmed':
        return t('workbench.git_device_sync_result_unconfirmed')
      case 'credential_payload_missing':
      case 'credential_payload_invalid':
      case 'git_sync_device_unavailable':
        return t('workbench.git_device_sync_delivery_error')
      case 'credential_lock_failed':
      case 'credential_lock_invalid':
        return t('workbench.git_device_sync_lock_error')
      case 'managed_git_config_invalid':
        return t('workbench.git_device_sync_generated_config_error')
      case 'credential_rollback_failed':
        return t('workbench.git_device_sync_rollback_error')
      case 'credential_stage_failed':
      case 'credential_publish_failed':
      case 'credential_apply_failed':
        return t('workbench.git_device_sync_failed')
    }
  }
  return error instanceof Error && error.message
    ? error.message
    : t('workbench.git_device_sync_failed')
}

function createGitSyncResources(
  connection: CloudSettingsConnection,
  refreshUser: () => Promise<unknown>
) {
  let api: ReturnType<typeof createSettingsDeviceApi> | undefined
  let refreshingUser: Promise<unknown> | undefined
  const getApi = () => (api ??= createSettingsDeviceApi(connection))
  const failure = (error: unknown) => {
    if (httpErrorStatus(error) === 401 && !refreshingUser) {
      refreshingUser = refreshUser()
        .catch(cause => {
          console.error('Failed to refresh cloud identity after Git sync read:', cause)
        })
        .finally(() => {
          refreshingUser = undefined
        })
    }
  }
  return {
    getApi,
    failure,
    summary: createAsyncResource(
      'settings/git-sync-summary',
      () => getApi().getGitAccountSyncSummary(),
      { failure }
    ),
    devices: createAsyncResource('settings/git-sync-devices', () => getApi().getAllDevices(), {
      failure,
    }),
  }
}

export function DeviceGitSyncSection(props: DeviceGitSyncSectionProps) {
  const cloudConnection = useOptionalCloudConnection()
  const connection = useMemo(
    () => ({
      isConnected: cloudConnection.isConnected,
      apiBaseUrl: cloudConnection.apiBaseUrl,
      token: cloudConnection.token,
      userId: cloudConnection.user?.id,
    }),
    [
      cloudConnection.isConnected,
      cloudConnection.apiBaseUrl,
      cloudConnection.token,
      cloudConnection.user?.id,
    ]
  )
  const [owner, setOwner] = useState({ connection, revision: 0 })
  if (owner.connection !== connection) setOwner({ connection, revision: owner.revision + 1 })
  return (
    <DeviceGitSyncContent
      key={owner.revision}
      {...props}
      connection={connection}
      cloudConnection={cloudConnection}
    />
  )
}

function DeviceGitSyncContent({
  devices,
  devicesLoading = false,
  onRefreshDevices,
  connection,
  cloudConnection,
}: DeviceGitSyncSectionProps & {
  connection: CloudSettingsConnection
  cloudConnection: ReturnType<typeof useOptionalCloudConnection>
}) {
  const { t } = useTranslation('common')
  const settingsUrl = gitAccountSettingsUrl(cloudConnection)
  const ready = !!(connection.isConnected && connection.apiBaseUrl && connection.token)
  const [resources] = useState(() =>
    createGitSyncResources(connection, cloudConnection.refreshUser)
  )
  const summary = useSyncExternalStore(
    ready ? resources.summary.subscribe : subscribeIdleResource,
    resources.summary.getSnapshot
  )
  const inventory = useSyncExternalStore(
    ready && devices === undefined ? resources.devices.subscribe : subscribeIdleResource,
    resources.devices.getSnapshot
  )
  const syncSummary = summary.data ?? null
  const activeDevices = devices ?? inventory.data ?? []
  const [syncing, setSyncing] = useState(false)
  const pending = useRef(false)
  const refreshingDevices = useRef(false)
  const [selectedDeviceId, setSelectedDeviceId] = useState('')
  const [syncFailure, setSyncFailure] = useState<{ cause: unknown } | null>(null)
  const [refreshFailure, setRefreshFailure] = useState<{ cause: unknown } | null>(null)
  const [syncResult, setSyncResult] = useState<DeviceGitAccountSyncResult | null>(null)
  const [confirmClear, setConfirmClear] = useState<string | null>(null)
  const eligibleDevices = activeDevices.filter(
    device =>
      device.status === 'online' &&
      (device.device_type === 'cloud' || device.device_type === 'remote') &&
      device.bind_shell === 'claudecode'
  )
  const activeSelectedDeviceId = eligibleDevices.some(
    device => device.device_id === selectedDeviceId
  )
    ? selectedDeviceId
    : ''
  const loading = ready && (!summary.settled || summary.status === 'loading')
  const inventoryPending = devicesLoading || (ready && devices === undefined && !inventory.settled)
  const inventoryError = devices === undefined && inventory.status === 'error'
  const inventoryUnavailable = inventoryPending || (devices === undefined && !inventory.data)
  const syncError = syncFailure
    ? syncApplyErrorMessage(t, syncFailure.cause)
    : summary.status === 'error'
      ? syncLoadErrorMessage(t, summary.error)
      : refreshFailure
        ? syncLoadErrorMessage(t, refreshFailure.cause)
        : inventoryError
          ? syncLoadErrorMessage(t, inventory.error)
          : null
  if (
    confirmClear &&
    (confirmClear !== activeSelectedDeviceId || !syncSummary || syncSummary.effective_count !== 0)
  )
    setConfirmClear(null)
  const loadSyncConfiguration = async () => {
    if (!ready || !resources.summary.hasSubscribers()) return
    setSyncFailure(null)
    setRefreshFailure(null)
    setSyncResult(null)
    void resources.summary.reload()
    if (devices === undefined) {
      if (resources.devices.getSnapshot().status !== 'loading') void resources.devices.reload()
    } else if (!refreshingDevices.current) {
      refreshingDevices.current = true
      try {
        await onRefreshDevices?.()
      } catch (cause) {
        if (resources.summary.hasSubscribers()) {
          setRefreshFailure({ cause })
          resources.failure(cause)
        }
      } finally {
        refreshingDevices.current = false
      }
    }
  }

  const performSync = async (allowEmpty: boolean) => {
    if (!ready || !resources.summary.hasSubscribers() || !activeSelectedDeviceId || pending.current)
      return
    if (
      allowEmpty &&
      (confirmClear !== activeSelectedDeviceId || syncSummary?.effective_count !== 0)
    )
      return
    pending.current = true
    setConfirmClear(null)
    setSyncing(true)
    setSyncFailure(null)
    setSyncResult(null)
    try {
      const result = await resources.getApi().syncGitAccounts(activeSelectedDeviceId, allowEmpty)
      if (resources.summary.hasSubscribers()) setSyncResult(result)
    } catch (syncFailure) {
      console.error('Failed to sync Git credentials to device:', syncFailure)
      if (resources.summary.hasSubscribers()) setSyncFailure({ cause: syncFailure })
    } finally {
      pending.current = false
      setSyncing(false)
    }
  }

  const requestSync = () => {
    if ((syncSummary?.effective_count ?? 0) === 0) {
      return
    }
    void performSync(false)
  }

  return (
    <>
      <section
        data-testid="git-device-sync-section"
        className="rounded-2xl border border-border bg-surface/70 px-4 py-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <Cloud className="mt-0.5 h-5 w-5 shrink-0 text-text-secondary" />
            <div>
              <h2 className="text-sm font-medium text-text-primary">
                {t('workbench.git_device_sync_title', '设备 Git 配置')}
              </h2>
              <p className="mt-1 text-xs leading-5 text-text-secondary">
                {t(
                  'workbench.git_device_sync_description',
                  '把云端 Git 账户同步到在线的 ClaudeCode 云端或远程设备。克隆或环境准备遇到认证失败时也会同步已配置账户，不修改本机原生 Git 配置。'
                )}
              </p>
              {settingsUrl && cloudConnection.isConnected && (
                <Button
                  variant="link"
                  size="sm"
                  data-testid="git-device-sync-configure"
                  onClick={() =>
                    void openExternalUrl(settingsUrl, { source: 'device-git-settings' })
                  }
                >
                  {t('workbench.git_access_configure')}
                </Button>
              )}
            </div>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="git-device-sync-refresh"
            onClick={() => void loadSyncConfiguration()}
            disabled={loading || syncing}
            className="inline-flex h-8 items-center gap-2 rounded-lg bg-muted px-3 text-sm text-text-primary hover:bg-hover disabled:opacity-50"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
            {t('workbench.git_device_sync_refresh', '刷新')}
          </ControlButton>
        </div>

        {!ready ? (
          <p data-testid="git-device-sync-disconnected" className="mt-4 text-xs text-text-muted">
            {t('workbench.git_device_sync_cloud_required', '连接 Wegent 云端后可同步 Git 配置。')}
          </p>
        ) : loading && !syncSummary ? (
          <div
            data-testid="git-device-sync-loading"
            className="mt-4 flex items-center gap-2 text-xs text-text-muted"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('workbench.git_device_sync_loading', '正在读取 Git 账户和设备…')}
          </div>
        ) : !syncSummary ? (
          syncError ? (
            <p
              data-testid="git-device-sync-error"
              className="mt-4 text-xs text-destructive wework:text-red-500"
            >
              {syncError}
            </p>
          ) : null
        ) : (
          <div className="mt-4 space-y-4">
            <div data-testid="git-device-sync-accounts">
              <div className="flex items-center gap-2 text-xs font-medium text-text-primary">
                <ShieldCheck className="h-4 w-4 text-success wework:text-green-500" />
                {t('workbench.git_device_sync_account_count', {
                  count: syncSummary.effective_count,
                  defaultValue: `将同步 ${syncSummary.effective_count} 个域`,
                })}
              </div>
              {syncSummary.accounts.length ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  {syncSummary.accounts.map((account, index) => (
                    <span
                      key={account.id ?? `${account.domain}-${index}`}
                      className={`rounded-full bg-muted px-2 py-1 text-xs ${
                        account.effective ? 'text-text-secondary' : 'text-text-muted line-through'
                      }`}
                    >
                      {account.provider} · {account.domain}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-xs text-text-muted">
                  {t('workbench.git_device_sync_no_accounts', '云端尚未配置 Git 账户。')}
                </p>
              )}
              {syncSummary.duplicate_count > 0 ? (
                <p
                  data-testid="git-device-sync-duplicate-warning"
                  className="mt-2 flex items-center gap-1.5 text-xs text-warning wework:text-yellow-500"
                >
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {t(
                    'workbench.git_device_sync_duplicate_warning',
                    '同一域只同步配置顺序中的第一个账户。'
                  )}
                </p>
              ) : null}
            </div>

            <label className="block text-xs font-medium text-text-primary">
              {t('workbench.git_device_sync_target', '目标设备')}
              <SelectRoot
                value={normalizeSelectValue(activeSelectedDeviceId)}
                onValueChange={selectedValue => {
                  if (selectedValue !== null) return setSelectedDeviceId(selectedValue)
                }}
                disabled={syncing || eligibleDevices.length === 0}
              >
                <SelectTrigger
                  data-testid="git-device-sync-select"
                  data-value={activeSelectedDeviceId}
                  className="mt-2 w-full"
                />
                <SelectContent>
                  <SelectItem value="">
                    {eligibleDevices.length
                      ? t('workbench.git_device_sync_select_placeholder', '请选择设备')
                      : inventoryPending
                        ? t('workbench.git_device_sync_loading', '正在读取 Git 账户和设备…')
                        : inventoryUnavailable
                          ? t('workbench.git_device_sync_load_failed', '读取设备 Git 配置失败')
                          : t('workbench.git_device_sync_no_devices', '没有可同步的在线设备')}
                  </SelectItem>
                  {eligibleDevices.map(device => (
                    <SelectItem key={device.device_id} value={String(device.device_id)}>
                      {device.name?.trim() || t('workbench.environment_device_unknown', '未知设备')}{' '}
                      · {device.device_type}
                    </SelectItem>
                  ))}
                </SelectContent>
              </SelectRoot>
            </label>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                data-testid="git-device-sync-submit"
                onClick={requestSync}
                size="sm"
                disabled={
                  !activeSelectedDeviceId ||
                  syncing ||
                  inventoryUnavailable ||
                  syncSummary.effective_count === 0
                }
              >
                {syncing ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {t('workbench.git_device_sync_submit', '同步 Git 配置')}
              </Button>
              {syncSummary.effective_count === 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="git-device-sync-clear"
                  disabled={!activeSelectedDeviceId || syncing || inventoryUnavailable}
                  onClick={() => setConfirmClear(activeSelectedDeviceId)}
                >
                  {t('workbench.git_device_sync_clear', '清理 Wegent Git 配置')}
                </Button>
              )}
              <span className="text-xs text-text-muted">
                {t(
                  'workbench.git_device_sync_security_hint',
                  '访问令牌不会返回到 Wework；目标设备会以私有文件保存凭据。'
                )}
              </span>
            </div>

            {syncResult ? (
              <div
                data-testid="git-device-sync-result"
                className={`rounded-lg px-3 py-2 text-xs ${
                  syncResult.status === 'synced'
                    ? 'bg-success/10 text-success wework:bg-green-500/10 wework:text-green-500'
                    : 'bg-warning/10 text-warning wework:bg-yellow-500/10 wework:text-yellow-500'
                }`}
              >
                <p>
                  {t('workbench.git_device_sync_success', {
                    count: syncResult.synced_domains.length,
                    defaultValue: `已同步 ${syncResult.synced_domains.length} 个域。`,
                  })}
                </p>
                {syncResult.removed_domains.length ? (
                  <p className="mt-1">
                    {t('workbench.git_device_sync_removed', {
                      domains: syncResult.removed_domains.join(', '),
                      defaultValue: `已移除：${syncResult.removed_domains.join(', ')}`,
                    })}
                  </p>
                ) : null}
                {syncResult.cli
                  .filter(
                    item =>
                      item.status !== 'configured' || item.reason_code === 'cli_git_protocol_failed'
                  )
                  .map(item => (
                    <p key={`${item.provider}-${item.domain}`} className="mt-1">
                      {item.provider} · {item.domain}:{' '}
                      {item.status === 'configured'
                        ? t('workbench.git_device_sync_cli_protocol_failed')
                        : item.status === 'not_installed'
                          ? t('workbench.git_device_sync_cli_missing', 'CLI 未安装，Git 认证已生效')
                          : t(
                              'workbench.git_device_sync_cli_failed',
                              'CLI 登录失败，Git 认证已生效'
                            )}
                      {item.status === 'failed' && item.detail ? `（${item.detail}）` : null}
                    </p>
                  ))}
                {syncResult.identity_warning_domains.length ? (
                  <p className="mt-1">
                    {t('workbench.git_device_sync_identity_warning', {
                      domains: syncResult.identity_warning_domains.join(', '),
                      defaultValue: `以下域缺少完整提交身份：${syncResult.identity_warning_domains.join(', ')}`,
                    })}
                  </p>
                ) : null}
                {syncResult.warning_codes.length ? (
                  <p data-testid="git-device-sync-managed-warning" className="mt-1">
                    {t(
                      'workbench.git_device_sync_managed_warning',
                      '部分旧的 Wegent 托管文件未能立即清理，可安全重试同步。'
                    )}
                  </p>
                ) : null}
                {syncResult.cli.some(item => item.status === 'configured') ? (
                  <p data-testid="git-device-sync-terminal-hint" className="mt-1">
                    {t(
                      'workbench.git_device_sync_terminal_hint',
                      'CLI 配置已更新，请打开新终端后使用。'
                    )}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        )}

        {syncError && syncSummary ? (
          <p
            data-testid="git-device-sync-error"
            className="mt-4 text-xs text-destructive wework:text-red-500"
          >
            {syncError}
          </p>
        ) : null}
      </section>

      {confirmClear ? (
        <DialogSurface
          onClose={() => setConfirmClear(null)}
          render={
            <div
              aria-labelledby="git-device-sync-clear-title"
              data-testid="git-device-sync-clear-dialog"
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            />
          }
        >
          <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <h2 id="git-device-sync-clear-title" className="text-sm font-medium text-text-primary">
              {t('workbench.git_device_sync_clear_confirm_title', '清理设备 Git 配置？')}
            </h2>
            <p className="mt-2 text-xs leading-5 text-text-secondary">
              {t(
                'workbench.git_device_sync_clear_confirm_description',
                '当前没有可同步账户。继续后只会删除所选设备上由 Wegent 管理的 Git 和 CLI 配置。'
              )}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="git-device-sync-clear-cancel"
                onClick={() => setConfirmClear(null)}
                className="h-8 rounded-lg bg-muted px-3 text-sm text-text-primary hover:bg-hover"
              >
                {t('common.cancel', '取消')}
              </ControlButton>
              <ControlButton
                variant="destructive"
                size="sm"
                type="button"
                data-testid="git-device-sync-clear-confirm"
                onClick={() => void performSync(true)}
                className="h-8 rounded-lg bg-destructive px-3 text-sm text-destructive-contrast hover:bg-destructive wework:bg-red-500 wework:text-white wework:hover:bg-red-600"
              >
                {t('workbench.git_device_sync_clear_confirm', '确认清理')}
              </ControlButton>
            </div>
          </div>
        </DialogSurface>
      ) : null}
    </>
  )
}
