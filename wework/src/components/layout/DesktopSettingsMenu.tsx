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
  type RuntimeUsageAvailability,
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
  LogOut,
  Settings,
  UsersRound,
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

const EMPTY_USAGE_AVAILABILITY: RuntimeUsageAvailability = { available: false, scope: null }

const antigravityAvailabilityResource = createAsyncResource<RuntimeUsageAvailability>(
  'settings-antigravity-quota-availability',
  async () =>
    (await getAntigravityUsageService()?.getUsageAvailability?.()) ?? EMPTY_USAGE_AVAILABILITY,
  { refreshOnSubscribe: true }
)

interface DesktopSettingsMenuProps {
  user: UserProfile | null
  onOpenSettings: () => void
  onOpenAbout: () => void
  onOpenImpersonation?: () => void
  onLogout: () => void
  onShowUpdateError: (error: AppUpdateError, retry: () => Promise<void>) => void
  showLogout?: boolean
}

export function DesktopSettingsMenu({
  onOpenSettings,
  onOpenAbout,
  onOpenImpersonation,
  onLogout,
  onShowUpdateError,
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
    antigravityUsageService?.getUsageAvailability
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
    { enabled: Boolean(antigravityUsageService?.getUsageAvailability) }
  )
  const antigravityAvailability = antigravityAvailabilitySnapshot.data ?? EMPTY_USAGE_AVAILABILITY
  const antigravityQuotaAvailable = antigravityAvailability.available
  const antigravityQuotaScope = antigravityQuotaAvailable ? antigravityAvailability.scope : null
  const antigravityUsageResource = useMemo(
    () =>
      createAsyncResource(
        `settings-antigravity-quota:${antigravityQuotaScope ?? 'none'}`,
        async signal => {
          if (!antigravityUsageService) {
            return emptyCodexUsageDisplay()
          }
          try {
            return await antigravityUsageService.getUsageDisplay()
          } catch (error) {
            if (
              !signal.aborted &&
              error instanceof DshExecutorTransportError &&
              (error.code === 'authentication_required' ||
                error.code === 'provider_unavailable' ||
                error.code === 'quota_unavailable' ||
                error.code === 'configuration_changed')
            ) {
              void antigravityAvailabilityResource.reload()
            }
            throw error
          }
        },
        { refreshOnSubscribe: true }
      ),
    [antigravityUsageService, antigravityQuotaScope]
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
  const antigravityQuotaLoading =
    antigravityUsageSnapshot.status === 'loading' ||
    (!antigravityUsageSnapshot.settled && antigravityUsageSnapshot.status === 'idle')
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
      data-antigravity-quota-scope={antigravityQuotaScope ?? ''}
      className="contents"
    >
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
          className="mb-1 ml-7 mr-1 rounded-lg bg-text-primary/[0.04] px-2.5 py-1.5"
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
          className="mb-1 ml-7 mr-1 rounded-lg bg-text-primary/[0.04] px-2.5 py-1.5"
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
          className="mb-1 ml-7 mr-1 rounded-lg bg-text-primary/[0.04] px-2.5 py-1.5"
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
                  : t('workbench.cloud_quota_signed_out', '登录后可查看云端额度')}
              </div>
            )
          ) : null}
        </div>
      ) : null}
      {onOpenImpersonation && (
        <SettingsMenuItem
          testId="impersonation-menu-button"
          icon={<UsersRound className="size-4 shrink-0 text-text-secondary" />}
          label={t('impersonation.title')}
          onClick={onOpenImpersonation}
        />
      )}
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
  const { t } = useTranslation('common')
  if (usage.groups && usage.groups.length > 0) {
    const visibleGroups = usage.groups
      .map(group => ({
        ...group,
        windows: group.windows.filter(window => !window.hideWhenNull || window.percent !== null),
      }))
      .filter(group => group.windows.length > 0)

    if (visibleGroups.length > 0) {
      return (
        <div className="space-y-2.5 text-xs leading-5 text-text-secondary">
          {visibleGroups.map(group => (
            <div key={group.id} className="space-y-1">
              <div className="text-xs font-medium leading-4 text-text-muted">{group.title}</div>
              <div className="space-y-1.5">
                {group.windows.map(window => (
                  <UsageWindowRow
                    key={window.id}
                    window={window}
                    formatResetTime={formatResetTime}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )
    }
  }

  const visibleWindows = usage.windows.filter(
    window => !window.hideWhenNull || window.percent !== null
  )
  if (visibleWindows.length === 0) {
    return (
      <div className="py-1 text-sm leading-[18px] text-text-secondary">
        {t('workbench.quota_unavailable', '暂无数据')}
      </div>
    )
  }

  return (
    <div className="space-y-1.5 text-xs leading-5 text-text-secondary">
      {visibleWindows.map(window => (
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
      ? t('workbench.quota_five_hour', window.title)
      : normalizedLabel === 'weekly' || normalizedLabel === '7d'
        ? t('workbench.quota_seven_day', window.title)
        : window.title
  const resetTime = formatResetTime(window.resetsAt, undefined, i18n.language)
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2">
        <span>{title}</span>
        <span className="shrink-0 font-medium tabular-nums text-text-primary">
          {window.percent === null ? t('workbench.quota_unavailable') : window.value}
        </span>
      </div>
      {window.percent !== null && (
        <div aria-hidden="true" className="h-1 overflow-hidden rounded-full bg-text-primary/10">
          <div
            className="h-full rounded-full bg-text-primary/70"
            style={{ width: `${window.percent}%` }}
          />
        </div>
      )}
      {resetTime && (
        <div className="text-xs leading-4 text-text-secondary">
          {t('workbench.quota_reset_time', { time: resetTime })}
        </div>
      )}
    </div>
  )
}

interface SettingsMenuItemProps {
  testId: string
  icon: ReactNode
  label: string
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
      className={`flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm font-normal leading-[18px] text-text-primary transition-colors hover:bg-muted keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60 md:min-h-8 ${active ? 'bg-muted' : ''}`}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {shortcut ? (
        <KeyboardShortcut
          value={shortcut}
          className="h-5 rounded-md bg-muted px-1.5 text-xs text-text-secondary"
        />
      ) : null}
      {trailing}
    </ControlButton>
  )
}
