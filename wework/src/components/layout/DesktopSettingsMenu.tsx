import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import { emptyWegentUsageDisplay, getWegentUsageDisplay } from '@/api/wegentUsage'
import { KeyboardShortcut } from '@/components/common/KeyboardShortcut'
import { useLocalCodexSubscriptionEnabled } from '@/features/app-preferences/useLocalCodexSubscriptionEnabled'
import { useOptionalAppUpdate } from '@/features/app-update/app-update-context'
import type { AppUpdateError } from '@/features/app-update/app-update-error'
import { formatAppUpdateErrorSummary } from '@/features/app-update/app-update-error-copy'
import {
  calculateAppUpdateDownloadPercent,
  formatAppUpdateVersion,
} from '@/features/app-update/app-update-format'
import { formatAppUpdateProgress } from '@/features/app-update/app-update-progress-copy'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import { useTranslation } from '@/hooks/useTranslation'
import { isLocalFirstAppRuntime } from '@/lib/runtime-mode'
import {
  getRuntimeProviderExtension,
  resolveRuntimeProviderExtension,
  type RuntimeProviderUsageService,
  type RuntimeUsageDisplay,
  type RuntimeUsageWindowDisplay,
} from '@/providers'
import type { User as UserProfile } from '@/types/api'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { ProgressRing } from '@wegent/collaboration/controls/ProgressBar'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  ChevronDown,
  Download,
  Gauge,
  Info,
  Loader2,
  LogIn,
  LogOut,
  Settings,
  TriangleAlert,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useMemo, useState, useSyncExternalStore } from 'react'

const getCodexUsageService = () => resolveRuntimeProviderExtension('usage', 'codex')
const getAntigravityUsageService = () => getRuntimeProviderExtension('acp', 'usage')
const emptyCodexUsageDisplay = () => getCodexUsageService().getEmptyUsageDisplay()
const formatCodexUsageResetTime = (resetsAt: number | null, now?: Date, locale?: string) =>
  getCodexUsageService().formatUsageResetTime(resetsAt, now, locale)
const getLocalCodexUsageDisplay = () => getCodexUsageService().getUsageDisplay()

const antigravityAvailabilityResource = createAsyncResource(
  'settings-antigravity-quota-availability',
  async () => (await getAntigravityUsageService()?.isUsageAvailable?.()) ?? false,
  { refreshOnSubscribe: true }
)

interface DesktopSettingsMenuProps {
  user: UserProfile | null
  onOpenSettings: () => void
  onOpenAbout: () => void
  onLogout: () => void
  onShowUpdateError: (error: AppUpdateError, retry: () => Promise<void>) => void
  onLogin?: () => void
  showLogout?: boolean
}

export function DesktopSettingsMenu({
  onOpenSettings,
  onOpenAbout,
  onLogout,
  onShowUpdateError,
  onLogin,
  showLogout,
}: DesktopSettingsMenuProps) {
  const { t } = useTranslation('common')
  const shouldShowLogout = showLogout ?? !isLocalFirstAppRuntime()
  const cloudConnection = useOptionalCloudConnection()
  const { enabled: codexSubscriptionEnabled } = useLocalCodexSubscriptionEnabled()
  const antigravityUsageService = getAntigravityUsageService()
  const [isCodexUsageExpanded, setIsCodexUsageExpanded] = useState(false)
  const [isAntigravityUsageExpanded, setIsAntigravityUsageExpanded] = useState(false)
  const [isWegentUsageExpanded, setIsWegentUsageExpanded] = useState(false)
  const [codexUsage, setCodexUsage] = useState<RuntimeUsageDisplay>(() => emptyCodexUsageDisplay())
  const antigravityAvailabilitySnapshot = useSyncExternalStore(
    antigravityUsageService?.isUsageAvailable
      ? antigravityAvailabilityResource.subscribe
      : subscribeIdleResource,
    antigravityAvailabilityResource.getSnapshot,
    antigravityAvailabilityResource.getSnapshot
  )
  useDOMEvent(
    'window',
    LOCAL_MODEL_SETTINGS_CHANGED_EVENT,
    () => {
      void antigravityAvailabilityResource.reload()
    },
    { enabled: Boolean(antigravityUsageService?.isUsageAvailable) }
  )
  const antigravityQuotaAvailable = Boolean(antigravityAvailabilitySnapshot.data)
  const antigravityAvailabilityError =
    antigravityAvailabilitySnapshot.status === 'error' && !antigravityQuotaAvailable
  const antigravityUsageResource = useMemo(
    () =>
      createAsyncResource(
        'settings-antigravity-quota',
        async () => {
          if (!antigravityUsageService) {
            return emptyCodexUsageDisplay()
          }
          try {
            return await antigravityUsageService.getUsageDisplay()
          } catch (error) {
            if (
              error instanceof DshExecutorTransportError &&
              (error.code === 'authentication_required' ||
                error.code === 'provider_unavailable' ||
                error.code === 'quota_unavailable')
            ) {
              void antigravityAvailabilityResource.reload()
            }
            throw error
          }
        },
        { refreshOnSubscribe: true }
      ),
    [antigravityUsageService]
  )
  const antigravityUsageSnapshot = useSyncExternalStore(
    antigravityQuotaAvailable && isAntigravityUsageExpanded
      ? antigravityUsageResource.subscribe
      : subscribeIdleResource,
    antigravityUsageResource.getSnapshot,
    antigravityUsageResource.getSnapshot
  )
  const antigravityUsage =
    antigravityUsageSnapshot.data ??
    antigravityUsageService?.getEmptyUsageDisplay() ??
    emptyCodexUsageDisplay()
  const antigravityQuotaLoading = antigravityUsageSnapshot.status === 'loading'
  const antigravityQuotaError =
    antigravityUsageSnapshot.status === 'error'
      ? t('workbench.quota_load_failed', '额度信息获取失败')
      : null
  const { isConnected, apiBaseUrl, token, serviceKey } = cloudConnection
  const wegentQuotaResource = useMemo(
    () =>
      createAsyncResource(serviceKey ?? 'settings-wegent-quota', () =>
        getWegentUsageDisplay({ isConnected, apiBaseUrl, token })
      ),
    [isConnected, apiBaseUrl, token, serviceKey]
  )
  const wegentQuotaSnapshot = useSyncExternalStore(
    isConnected ? wegentQuotaResource.subscribe : subscribeIdleResource,
    wegentQuotaResource.getSnapshot,
    wegentQuotaResource.getSnapshot
  )
  const wegentUsage = wegentQuotaSnapshot.data ?? emptyWegentUsageDisplay()
  const wegentQuotaLoading = wegentQuotaSnapshot.status === 'loading'
  const wegentQuotaError =
    wegentQuotaSnapshot.status === 'error'
      ? t('workbench.quota_load_failed', '额度信息获取失败')
      : null
  const [codexQuotaLoading, setCodexQuotaLoading] = useState(false)
  const [codexQuotaError, setCodexQuotaError] = useState<string | null>(null)
  const appUpdate = useOptionalAppUpdate()
  const availableUpdate = appUpdate?.availableUpdate ?? null
  const updateStatus = appUpdate?.status ?? 'idle'
  const downloadProgress = appUpdate?.downloadProgress ?? null
  const updateError = appUpdate?.error ?? null
  const updateErrorSummary = updateError ? formatAppUpdateErrorSummary(updateError, t) : null
  const checkNow = appUpdate?.checkNow
  const installUpdate = appUpdate?.installUpdate

  const loadCodexUsage = () => {
    if (codexQuotaLoading) {
      return
    }

    setCodexQuotaLoading(true)
    setCodexQuotaError(null)
    getLocalCodexUsageDisplay()
      .then(data => {
        setCodexUsage(data)
      })
      .catch(() => {
        setCodexQuotaError(t('workbench.quota_load_failed', '额度信息获取失败'))
      })
      .finally(() => {
        setCodexQuotaLoading(false)
      })
  }

  const loadWegentUsage = () => {
    if (!isConnected || wegentQuotaResource.getSnapshot().status === 'loading') return
    void wegentQuotaResource.reload()
  }

  const handleCodexUsageClick = () => {
    const shouldExpand = !isCodexUsageExpanded
    setIsCodexUsageExpanded(shouldExpand)

    if (shouldExpand) {
      loadCodexUsage()
    }
  }

  const handleAntigravityUsageClick = () => {
    setIsAntigravityUsageExpanded(expanded => !expanded)
  }

  const handleWegentUsageClick = () => {
    const shouldExpand = !isWegentUsageExpanded
    setIsWegentUsageExpanded(shouldExpand)

    if (shouldExpand) {
      loadWegentUsage()
    }
  }

  const handleUpdateClick = async () => {
    if (availableUpdate && installUpdate) {
      await installUpdate()
      return
    }

    await checkNow?.()
  }

  const updateButtonLabel = availableUpdate
    ? formatAppUpdateVersion(
        t('workbench.app_update_install', {
          defaultValue: '更新到 {{version}}',
          version: availableUpdate.version,
        }),
        availableUpdate.version
      )
    : t('workbench.app_update_check', { defaultValue: '检查更新' })
  const isUpdateBusy =
    updateStatus === 'checking' || updateStatus === 'downloading' || updateStatus === 'installing'
  const downloadPercent = downloadProgress
    ? calculateAppUpdateDownloadPercent(
        downloadProgress.downloadedBytes,
        downloadProgress.totalBytes
      )
    : null
  const updateMessage =
    updateStatus === 'downloading' || updateStatus === 'installing'
      ? null
      : availableUpdate
        ? formatAppUpdateVersion(
            t('workbench.app_update_available', {
              defaultValue: '发现新版本 {{version}}',
              version: availableUpdate.version,
            }),
            availableUpdate.version
          )
        : updateStatus === 'upToDate'
          ? t('workbench.app_update_up_to_date', {
              defaultValue: '已是最新版本',
            })
          : null
  const downloadMessage =
    updateStatus === 'downloading' ? formatAppUpdateProgress(downloadProgress, t) : null

  return (
    <div
      data-testid="settings-menu"
      data-antigravity-quota-state={antigravityAvailabilitySnapshot.status}
      className="contents"
    >
      {onLogin ? (
        <>
          <SettingsMenuItem
            testId="login-menu-button"
            icon={<LogIn className="h-4 w-4 shrink-0 text-text-secondary" />}
            label={t('workbench.account_cloud_login', '登录 Wegent')}
            description={t('workbench.account_cloud_login_description', '连接云端模型、设备和同步')}
            onClick={onLogin}
          />
          <div className="mx-2 my-1 border-t border-border/70" />
        </>
      ) : null}
      <SettingsMenuItem
        testId="settings-menu-button"
        icon={<Settings className="h-4 w-4 shrink-0 text-text-secondary" />}
        label={t('workbench.settings', '设置')}
        shortcut="Command+,"
        onClick={onOpenSettings}
      />
      <SettingsMenuItem
        testId="check-app-update-button"
        icon={
          updateStatus === 'downloading' && downloadPercent !== null ? (
            <ProgressRing
              value={downloadPercent}
              label={t('workbench.app_update_downloading_progress', { progress: downloadPercent })}
              testId="app-update-download-icon-progress"
            />
          ) : isUpdateBusy ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-text-secondary" />
          ) : (
            <Download className="h-4 w-4 shrink-0 text-text-secondary" />
          )
        }
        label={updateButtonLabel}
        onClick={handleUpdateClick}
        disabled={isUpdateBusy}
        active={Boolean(updateError)}
      />
      {downloadMessage ? (
        <div
          data-testid="app-update-download-progress"
          className="space-y-1.5 pb-2 pl-8 pr-3 text-xs font-medium leading-[18px] text-text-secondary"
        >
          <div className="h-1 overflow-hidden rounded-full bg-muted">
            <div
              className={
                downloadPercent === null
                  ? 'h-full w-1/3 animate-pulse rounded-full bg-primary'
                  : 'h-full rounded-full bg-primary transition-[width] duration-200'
              }
              style={downloadPercent === null ? undefined : { width: `${downloadPercent}%` }}
            />
          </div>
          <span>{downloadMessage}</span>
        </div>
      ) : null}
      {updateMessage || updateErrorSummary ? (
        <div
          data-testid="app-update-status"
          role={updateErrorSummary ? 'status' : undefined}
          className="pb-2 pl-8 pr-3 text-xs font-medium leading-[18px] text-text-secondary"
        >
          {updateError && updateErrorSummary ? (
            <div className="flex items-start gap-2">
              <TriangleAlert
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning wework:text-orange-600 wework:dark:text-orange-400"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1">{updateErrorSummary}</span>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="app-update-error-details-button"
                onClick={() => onShowUpdateError(updateError, handleUpdateClick)}
                className="shrink-0 rounded-sm text-focus underline-offset-2 hover:underline focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/40 wework:text-blue-600 wework:dark:text-blue-300"
              >
                {t('workbench.app_update_error_details', '查看错误详情')}
              </ControlButton>
            </div>
          ) : (
            updateMessage
          )}
        </div>
      ) : null}
      <SettingsMenuItem
        testId="about-menu-button"
        icon={<Info className="h-4 w-4 shrink-0 text-text-secondary" />}
        label={t('workbench.settings_nav_about', '关于')}
        onClick={onOpenAbout}
      />
      <div className="mx-2 my-1 border-t border-border/70" />
      {codexSubscriptionEnabled ? (
        <SettingsMenuItem
          testId="usage-menu-button"
          icon={<Gauge className="h-4 w-4 shrink-0 text-text-secondary" />}
          label={t('workbench.remaining_usage', 'Codex 剩余额度')}
          onClick={handleCodexUsageClick}
          ariaExpanded={isCodexUsageExpanded}
          ariaControls="codex-remaining-usage-panel"
          trailing={
            <ChevronDown
              className={`h-4 w-4 shrink-0 text-text-secondary transition-transform ${
                isCodexUsageExpanded ? 'rotate-180' : ''
              }`}
            />
          }
        />
      ) : null}
      {codexSubscriptionEnabled && isCodexUsageExpanded ? (
        <div
          id="codex-remaining-usage-panel"
          data-testid="usage-detail-panel"
          className="pb-2 pl-8 pr-3 pt-1"
        >
          {codexQuotaLoading ? (
            <div className="py-1 text-sm leading-[18px] text-text-secondary">
              {t('common.loading', '加载中...')}
            </div>
          ) : null}
          {codexQuotaError ? (
            <div className="py-1 text-sm leading-[18px] text-text-secondary">{codexQuotaError}</div>
          ) : null}
          {!codexQuotaLoading && !codexQuotaError ? (
            <UsageDisplayContent usage={codexUsage} formatResetTime={formatCodexUsageResetTime} />
          ) : null}
        </div>
      ) : null}
      {antigravityAvailabilityError ? (
        <SettingsMenuItem
          testId="antigravity-usage-retry-button"
          icon={<Gauge className="h-4 w-4 shrink-0 text-text-secondary" />}
          label={t('workbench.antigravity_remaining_usage', 'Antigravity 剩余额度')}
          description={t('workbench.quota_load_failed', '额度信息获取失败')}
          onClick={() => void antigravityAvailabilityResource.reload()}
          trailing={
            <span className="shrink-0 text-xs text-text-secondary">
              {t('common.retry', '重试')}
            </span>
          }
        />
      ) : null}
      {antigravityQuotaAvailable ? (
        <SettingsMenuItem
          testId="antigravity-usage-menu-button"
          icon={<Gauge className="h-4 w-4 shrink-0 text-text-secondary" />}
          label={t('workbench.antigravity_remaining_usage', 'Antigravity 剩余额度')}
          onClick={handleAntigravityUsageClick}
          ariaExpanded={isAntigravityUsageExpanded}
          ariaControls="antigravity-remaining-usage-panel"
          trailing={
            <ChevronDown
              className={`h-4 w-4 shrink-0 text-text-secondary transition-transform ${
                isAntigravityUsageExpanded ? 'rotate-180' : ''
              }`}
            />
          }
        />
      ) : null}
      {antigravityQuotaAvailable && isAntigravityUsageExpanded ? (
        <div
          id="antigravity-remaining-usage-panel"
          data-testid="antigravity-usage-detail-panel"
          className="pb-2 pl-8 pr-3 pt-1"
        >
          {antigravityQuotaLoading ? (
            <div className="py-1 text-sm leading-[18px] text-text-secondary">
              {t('common.loading', '加载中...')}
            </div>
          ) : null}
          {antigravityQuotaError ? (
            <div className="py-1 text-sm leading-[18px] text-text-secondary">
              {antigravityQuotaError}
            </div>
          ) : null}
          {!antigravityQuotaLoading && !antigravityQuotaError ? (
            <UsageDisplayContent
              usage={antigravityUsage}
              formatResetTime={
                antigravityUsageService?.formatUsageResetTime ?? formatCodexUsageResetTime
              }
            />
          ) : null}
        </div>
      ) : null}
      <SettingsMenuItem
        testId="wegent-usage-menu-button"
        icon={<Gauge className="h-4 w-4 shrink-0 text-text-secondary" />}
        label={
          wegentUsage.status === 'available'
            ? wegentUsage.sourceText
            : t('workbench.wegent_remaining_usage', '云端额度')
        }
        onClick={handleWegentUsageClick}
        ariaExpanded={isWegentUsageExpanded}
        ariaControls="wegent-remaining-usage-panel"
        trailing={
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-text-secondary transition-transform ${
              isWegentUsageExpanded ? 'rotate-180' : ''
            }`}
          />
        }
      />
      {isWegentUsageExpanded ? (
        <div
          id="wegent-remaining-usage-panel"
          data-testid="wegent-usage-detail-panel"
          className="pb-2 pl-8 pr-3 pt-1"
        >
          {wegentQuotaLoading ? (
            <div className="py-1 text-sm leading-[18px] text-text-secondary">
              {t('common.loading', '加载中...')}
            </div>
          ) : null}
          {wegentQuotaError ? (
            <div className="py-1 text-sm leading-[18px] text-text-secondary">
              {wegentQuotaError}
            </div>
          ) : null}
          {!wegentQuotaLoading && !wegentQuotaError ? (
            wegentUsage.status === 'available' ? (
              <div className="space-y-1 text-xs leading-5 text-text-secondary">
                <div className="min-w-0">
                  <div>{wegentUsage.sourceText}</div>
                  <div className="break-words font-semibold text-text-primary">
                    {wegentUsage.value}
                  </div>
                </div>
                <div className="break-words text-text-muted">{wegentUsage.detail}</div>
              </div>
            ) : (
              <div className="py-1 text-sm leading-[18px] text-text-secondary">
                {cloudConnection.isConnected
                  ? t('workbench.quota_load_failed', '额度信息获取失败')
                  : t('workbench.account_cloud_login', '登录 Wegent')}
              </div>
            )
          ) : null}
        </div>
      ) : null}
      {shouldShowLogout ? (
        <SettingsMenuItem
          testId="logout-menu-button"
          icon={<LogOut className="h-4 w-4 shrink-0 text-text-secondary" />}
          label={t('workbench.logout', '退出登录')}
          onClick={onLogout}
        />
      ) : null}
    </div>
  )
}

function UsageDisplayContent({
  usage,
  formatResetTime,
}: {
  usage: RuntimeUsageDisplay
  formatResetTime: RuntimeProviderUsageService['formatUsageResetTime']
}) {
  if (usage.groups && usage.groups.length > 0) {
    return (
      <div className="space-y-2.5 text-xs leading-5 text-text-secondary">
        {usage.groups.map(group => {
          const visibleWindows = group.windows.filter(
            window => !window.hideWhenNull || window.percent !== null
          )
          if (visibleWindows.length === 0) return null
          return (
            <div key={group.id} className="space-y-1">
              <div className="text-xs font-medium leading-4 text-text-muted">{group.title}</div>
              <div className="space-y-1.5">
                {visibleWindows.map(window => (
                  <UsageWindowRow
                    key={window.id}
                    window={window}
                    formatResetTime={formatResetTime}
                  />
                ))}
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className="space-y-1.5 text-xs leading-5 text-text-secondary">
      {usage.windows
        .filter(window => !window.hideWhenNull || window.percent !== null)
        .map(window => (
          <UsageWindowRow key={window.id} window={window} formatResetTime={formatResetTime} />
        ))}
    </div>
  )
}

function UsageWindowRow({
  window,
  formatResetTime,
}: {
  window: RuntimeUsageWindowDisplay
  formatResetTime: RuntimeProviderUsageService['formatUsageResetTime']
}) {
  const { t, i18n } = useTranslation('common')
  const normalizedLabel = window.label.trim().toLowerCase()
  const title =
    normalizedLabel === '5h'
      ? t('workbench.quota_window_5h', window.title)
      : normalizedLabel === 'weekly' || normalizedLabel === '7d'
        ? t('workbench.quota_window_7d', window.title)
        : window.title
  const resetTime = formatResetTime(window.resetsAt, undefined, i18n.language)
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="whitespace-nowrap">{title}</div>
        {resetTime ? (
          <div className="mt-0.5 whitespace-nowrap text-xs leading-4 text-text-muted">
            {t('workbench.quota_resets_at', {
              defaultValue: '{{time}} 重置',
              time: resetTime,
            })}
          </div>
        ) : null}
      </div>
      <span className="shrink-0 whitespace-nowrap font-semibold text-text-primary">
        {window.value}
      </span>
    </div>
  )
}

interface SettingsMenuItemProps {
  testId: string
  icon: ReactNode
  label: string
  description?: string
  shortcut?: string
  trailing?: ReactNode
  active?: boolean
  disabled?: boolean
  ariaExpanded?: boolean
  ariaControls?: string
  onClick?: () => void | Promise<void>
}

function SettingsMenuItem({
  testId,
  icon,
  label,
  description,
  shortcut,
  trailing,
  active = false,
  disabled = false,
  ariaExpanded,
  ariaControls,
  onClick,
}: SettingsMenuItemProps) {
  return (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      className={`flex w-full items-center gap-2 rounded-lg px-2 text-left text-sm font-normal leading-[18px] text-text-primary transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60 ${
        description ? 'min-h-12 py-2' : 'h-8'
      } ${active ? 'bg-hover' : ''}`}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {description ? (
          <span className="block truncate text-xs font-normal leading-4 text-text-muted">
            {description}
          </span>
        ) : null}
      </span>
      {shortcut ? (
        <KeyboardShortcut
          value={shortcut}
          className="h-6 bg-muted px-2 text-sm text-text-secondary"
        />
      ) : null}
      {trailing}
    </ControlButton>
  )
}
