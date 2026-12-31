import { QuotaDetails } from './QuotaDetails'
import { useWorkbenchQuotas, type QuotaSource } from './workbenchQuotas'
import { KeyboardShortcut } from '@/components/common/KeyboardShortcut'
import { useOptionalAppUpdate } from '@/features/app-update/app-update-context'
import type { AppUpdateError } from '@/features/app-update/app-update-error'
import { formatAppUpdateErrorSummary } from '@/features/app-update/app-update-error-copy'
import {
  calculateAppUpdateDownloadPercent,
  formatAppUpdateVersion,
} from '@/features/app-update/app-update-format'
import { formatAppUpdateProgress } from '@/features/app-update/app-update-progress-copy'
import { useTranslation } from '@/hooks/useTranslation'
import { isLocalFirstAppRuntime } from '@/lib/runtime-mode'
import { ProgressRing } from '@wegent/collaboration/controls/ProgressBar'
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
import { useState } from 'react'

interface DesktopSettingsMenuProps {
  accountTools?: ReactNode
  onOpenSettings: () => void
  onOpenAbout: () => void
  onOpenImpersonation?: () => void
  onLogout: () => void
  onShowUpdateError: (error: AppUpdateError, retry: () => Promise<void>) => void
  showLogout?: boolean
}

export function DesktopSettingsMenu({
  accountTools,
  onOpenSettings,
  onOpenAbout,
  onOpenImpersonation,
  onLogout,
  onShowUpdateError,
  showLogout,
}: DesktopSettingsMenuProps) {
  const { t } = useTranslation('common')
  const shouldShowLogout = showLogout ?? !isLocalFirstAppRuntime()
  const { availability, scope, sources } = useWorkbenchQuotas()
  const appUpdate = useOptionalAppUpdate()
  const availableUpdate = appUpdate?.availableUpdate ?? null
  const updateStatus = appUpdate?.status ?? 'idle'
  const downloadProgress = appUpdate?.downloadProgress ?? null
  const updateError = appUpdate?.error ?? null
  const updateErrorSummary = updateError ? formatAppUpdateErrorSummary(updateError, t) : null
  const checkNow = appUpdate?.checkNow
  const installUpdate = appUpdate?.installUpdate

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
      data-antigravity-quota-state={availability.status}
      data-antigravity-quota-scope={scope ?? ''}
      className="contents"
    >
      <SettingsMenuItem
        testId="settings-menu-button"
        icon={<Settings className="h-4 w-4 shrink-0 text-text-secondary" />}
        label={t('workbench.settings', '设置')}
        shortcut="Command+,"
        onClick={onOpenSettings}
      />
      {accountTools}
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
      {sources.map(source => (
        <QuotaMenuItem key={source.id} source={source} />
      ))}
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

function QuotaMenuItem({ source }: { source: QuotaSource }) {
  const { t } = useTranslation('common')
  const [expanded, setExpanded] = useState(false)
  if (!source.showInMenu) return null
  const testPrefix = source.id === 'codex' ? '' : source.id + '-'
  const panelId = source.id + '-remaining-usage-panel'
  const label =
    source.id === 'wegent' && source.snapshot.data?.status === 'available'
      ? source.snapshot.data.sourceText
      : t(source.titleKey)
  return (
    <>
      <SettingsMenuItem
        testId={`${testPrefix}usage-menu-button`}
        icon={<Gauge className="size-4 shrink-0 text-text-secondary" />}
        label={label}
        onClick={() => {
          if (!expanded) source.reload()
          setExpanded(!expanded)
        }}
        ariaExpanded={expanded}
        ariaControls={panelId}
        trailing={
          <ChevronDown
            className={`size-4 shrink-0 text-text-secondary transition-transform ${expanded ? 'rotate-180' : ''}`}
          />
        }
      />
      {expanded && (
        <div
          id={panelId}
          data-testid={`${testPrefix}usage-detail-panel`}
          className="mb-1 ml-7 mr-1 rounded-lg bg-text-primary/[0.04] px-2.5 py-1.5 text-xs text-text-secondary"
        >
          <QuotaDetails source={source} />
        </div>
      )}
    </>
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
