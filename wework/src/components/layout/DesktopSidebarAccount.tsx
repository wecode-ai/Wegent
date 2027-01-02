import { SidebarTools } from './SidebarTools'
import { useActivateWorkbenchQuotas } from './workbenchQuotas'
import { STATUS_BAR_BUTTON_CLASS, STATUS_BAR_TEXT_BUTTON_CLASS } from './paneHeaderStyles'
import { StatusBarVisibleContext, useSidebarServices } from './sidebarToolContext'
import { LOCAL_USER } from '@/api/local/localSession'
import { Tooltip } from '@/components/ui/tooltip'
import { getRuntimeConfig } from '@/config/runtime'
import { useOptionalAppUpdate } from '@/features/app-update/app-update-context'
import type { AppUpdateError } from '@/features/app-update/app-update-error'
import { AppUpdateErrorDetailsDialog } from '@/features/app-update/AppUpdateErrorDetailsDialog'
import { formatAppUpdateErrorSummary } from '@/features/app-update/app-update-error-copy'
import { calculateAppUpdateDownloadPercent } from '@/features/app-update/app-update-format'
import { formatAppUpdateProgress } from '@/features/app-update/app-update-progress-copy'
import { isCloudConnectionUiAvailable } from '@/features/cloud-connection/cloudConnectionAvailability'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { lazyWorkspaceView } from '@/features/workspace-tabs/lazyWorkspaceView'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { User as UserProfile } from '@/types/api'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { ProgressRing } from '@wegent/collaboration/controls/ProgressBar'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { ChevronDown, Download, Loader2, LogIn, Settings, UserRound } from 'lucide-react'
import { lazy, memo, Suspense, useContext, useRef, useState, type RefObject } from 'react'

const DesktopSettingsMenu = lazyWorkspaceView(
  'account-settings',
  async () => (await import('./DesktopSettingsMenu')).DesktopSettingsMenu
)

const ImpersonationDialog = lazy(async () => ({
  default: (await import('@/features/cloud-connection/ImpersonationDialog')).ImpersonationDialog,
}))

export interface DesktopSidebarAccountSettingsOptions {
  autoOpenAddCloudDeviceDialog?: boolean
  settingsPage?: 'about' | 'connections' | 'execution-environments'
}

interface DesktopSidebarAccountProps {
  user: UserProfile | null
  onOpenSettings: (options?: DesktopSidebarAccountSettingsOptions) => void
  onLogout: () => void
  containerRef?: RefObject<HTMLDivElement | null>
}

function getSidebarAccountSummary(user: UserProfile | null, fallback: string) {
  const userName = user?.user_name?.trim()
  const email = user?.email?.trim()
  const label = userName || email || fallback
  const detail = email && email !== label ? email : fallback
  return {
    label,
    detail,
  }
}

function formatSidebarTemplate(template: string, values: Record<string, string>) {
  return Object.entries(values).reduce(
    (result, [key, value]) => result.replaceAll(`{{${key}}}`, value),
    template
  )
}

function SidebarAppUpdateButton({ onBeforeInstall }: { onBeforeInstall?: () => void }) {
  const { t } = useTranslation('common')
  const appUpdate = useOptionalAppUpdate()
  const availableUpdate = appUpdate?.availableUpdate ?? null
  const status = appUpdate?.status ?? 'idle'
  const downloadProgress = appUpdate?.downloadProgress ?? null
  const error = appUpdate?.error ?? null
  const errorSummary = error ? formatAppUpdateErrorSummary(error, t) : null
  const busy = status === 'checking' || status === 'downloading' || status === 'installing'
  const downloadPercent = downloadProgress
    ? calculateAppUpdateDownloadPercent(
        downloadProgress.downloadedBytes,
        downloadProgress.totalBytes
      )
    : null

  if (!appUpdate || !availableUpdate) return null

  const title = formatSidebarTemplate(
    t('workbench.app_update_install', {
      defaultValue: '更新到 {{version}}',
      version: availableUpdate.version,
    }),
    { version: availableUpdate.version }
  )
  const downloadTitle = formatAppUpdateProgress(downloadProgress, t)
  const actionLabel = status === 'downloading' ? downloadTitle : title
  const button = (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="sidebar-app-update-button"
      disabled={busy}
      onClick={() => {
        onBeforeInstall?.()
        void appUpdate.installUpdate()
      }}
      aria-label={errorSummary ?? actionLabel}
      className={cn(
        'group relative inline-flex h-[var(--workbench-status-height,1.75rem)] w-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-60',
        errorSummary
          ? 'text-destructive hover:bg-destructive/10 wework:text-red-500 wework:hover:bg-red-500/10'
          : 'text-[rgb(var(--color-sidebar-text-secondary))] hover:bg-[rgb(var(--color-sidebar-hover))] hover:text-[rgb(var(--color-sidebar-text-primary))]'
      )}
    >
      {status === 'downloading' && downloadPercent !== null ? (
        <ProgressRing
          value={downloadPercent}
          label={t('workbench.app_update_downloading_progress', { progress: downloadPercent })}
          testId="sidebar-app-update-download-progress"
        />
      ) : busy ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <Download className="sidebar-update-download-icon h-4 w-4" />
      )}
      {!busy && (
        <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-text-primary ring-2 ring-[rgb(var(--color-sidebar-hover))]" />
      )}
      {errorSummary && (
        <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-destructive ring-2 ring-[rgb(var(--color-sidebar-hover))] wework:bg-red-500" />
      )}
    </ControlButton>
  )

  return (
    <Tooltip
      label={errorSummary ?? actionLabel}
      testId={errorSummary ? 'sidebar-app-update-error' : 'sidebar-app-update-tooltip'}
      className={errorSummary ? 'text-destructive' : undefined}
    >
      <span className="inline-flex shrink-0" tabIndex={busy ? 0 : undefined}>
        {button}
      </span>
    </Tooltip>
  )
}

export function DesktopSidebarAccount(props: DesktopSidebarAccountProps) {
  const hasStatusBar = useContext(StatusBarVisibleContext)
  return hasStatusBar ? null : <AccountMenu {...props} />
}

const AccountMenu = memo(function AccountMenu({
  user,
  onOpenSettings,
  onLogout,
  containerRef: containerRefProp,
  inStatusBar = false,
}: DesktopSidebarAccountProps & { inStatusBar?: boolean }) {
  const { t } = useTranslation('common')
  const portalTheme = useCollaborationPortalTheme()
  const cloudContext = useContext(CloudConnectionContext)
  const cloud = useOptionalCloudConnection()
  const appUpdate = useOptionalAppUpdate()
  const usesCloudAccount =
    (isCloudConnectionUiAvailable() && Boolean(getRuntimeConfig().wegentBackendUrl)) ||
    Boolean(cloudContext?.isConnected && cloudContext.backendUrl)
  const requiresCloudLogin = usesCloudAccount && !cloud.isConnected
  const hasAvailableAppUpdate = Boolean(appUpdate?.availableUpdate)
  const accountUser = usesCloudAccount ? cloud.user : user
  const account = requiresCloudLogin
    ? {
        label: t('workbench.account_cloud_login', '登录 Wegent'),
        detail: t('workbench.account_cloud_login_description', '连接云端模型、设备和同步'),
      }
    : getSidebarAccountSummary(accountUser, t('workbench.account_fallback', '当前账号'))
  const [menuOpen, setMenuOpen] = useState(false)
  const activateQuotas = useActivateWorkbenchQuotas()
  const [updateFailure, setUpdateFailure] = useState<{
    error: AppUpdateError
    retry: () => Promise<void>
  } | null>(null)
  const [cloudDialogOpen, setCloudDialogOpen] = useState(false)
  const [impersonationOpen, setImpersonationOpen] = useState(false)
  const internalContainerRef = useRef<HTMLDivElement>(null)
  const containerRef = containerRefProp ?? internalContainerRef
  const AccountIcon = requiresCloudLogin ? LogIn : UserRound
  const settingsLabel = t('workbench.account_and_settings', '账户与设置')
  const separateActions = requiresCloudLogin || inStatusBar
  const statusLogin = inStatusBar && requiresCloudLogin
  const showSignedInAccount =
    inStatusBar && !requiresCloudLogin && accountUser !== null && accountUser.id !== LOCAL_USER.id
  const openSettings = () => {
    setMenuOpen(false)
    onOpenSettings()
  }
  const accountTooltip =
    account.label === account.detail ? account.label : `${account.label} · ${account.detail}`
  const accountClassName = inStatusBar
    ? STATUS_BAR_TEXT_BUTTON_CLASS
    : cn(
        'flex h-full min-w-0 flex-1 items-center gap-2 rounded-[10px] py-2 pl-2 text-left text-sidebar-text-primary',
        requiresCloudLogin
          ? 'hover:bg-sidebar-hover keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus'
          : hasAvailableAppUpdate
            ? 'pr-[72px]'
            : 'pr-10'
      )
  const accountContent = (
    <>
      <span
        data-testid="sidebar-account-avatar"
        className={cn(
          'flex shrink-0 items-center justify-center',
          !statusLogin && 'size-8 rounded-full bg-text-primary/[0.07]'
        )}
      >
        <AccountIcon className="h-4 w-4" aria-hidden="true" />
      </span>
      {statusLogin ? (
        <>
          <span className="hidden md:inline">{account.label}</span>
          <span className="hidden min-[420px]:inline md:hidden">{t('workbench.login_action')}</span>
        </>
      ) : (
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold leading-[18px]">
            {account.label}
          </span>
          {account.detail !== account.label && (
            <span className="block truncate text-xs font-normal leading-4 text-sidebar-text-secondary">
              {account.detail}
            </span>
          )}
        </span>
      )}
    </>
  )
  const loginButton = requiresCloudLogin && (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="login-menu-button"
      className={accountClassName}
      aria-label={account.label}
      tooltip={inStatusBar ? accountTooltip : undefined}
      onClick={() => {
        setMenuOpen(false)
        setCloudDialogOpen(true)
      }}
    >
      {accountContent}
    </ControlButton>
  )
  const menuButtonClass = inStatusBar
    ? showSignedInAccount
      ? STATUS_BAR_TEXT_BUTTON_CLASS
      : STATUS_BAR_BUTTON_CLASS
    : requiresCloudLogin
      ? 'sidebar-icon-action'
      : accountClassName
  const menuLabel = showSignedInAccount ? account.label + ' · ' + settingsLabel : settingsLabel
  const menuTrigger = (
    <PopoverTrigger
      render={
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="settings-button"
          className={menuButtonClass}
          aria-label={menuLabel}
          tooltip={showSignedInAccount ? accountTooltip : undefined}
          showTooltip={separateActions}
        />
      }
    >
      {inStatusBar ? (
        statusLogin ? (
          <ChevronDown aria-hidden="true" />
        ) : (
          <>
            <UserRound className="size-4 shrink-0" aria-hidden="true" />
            {showSignedInAccount && (
              <span
                data-testid="workbench-account-button"
                className="relative -top-px max-w-16 truncate max-[480px]:sr-only md:max-w-28 lg:max-w-36"
              >
                {account.label}
              </span>
            )}
          </>
        )
      ) : requiresCloudLogin ? (
        <Settings className="size-4" aria-hidden="true" />
      ) : (
        accountContent
      )}
    </PopoverTrigger>
  )

  return (
    <>
      <Popover
        open={menuOpen}
        onOpenChange={open => {
          if (open) activateQuotas?.()
          setMenuOpen(open)
        }}
      >
        <div
          ref={containerRef}
          data-testid="desktop-sidebar-account"
          className="group/account relative shrink-0"
        >
          <div
            className={cn(
              'relative flex items-center transition-colors',
              separateActions
                ? 'gap-1'
                : 'group-hover/account:bg-[rgb(var(--color-sidebar-hover))] group-focus-within/account:bg-[rgb(var(--color-sidebar-hover))]',
              inStatusBar ? 'max-md:gap-0' : 'h-[60px] rounded-[10px]',
              !inStatusBar && separateActions && 'pr-0.5'
            )}
          >
            {loginButton}
            {menuTrigger}
            {inStatusBar && (
              <>
                <SidebarTools placement="account" />
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="workbench-settings-button"
                  className={STATUS_BAR_BUTTON_CLASS}
                  aria-label={t('workbench.settings')}
                  showTooltip
                  onClick={openSettings}
                >
                  <Settings aria-hidden="true" />
                </ControlButton>
              </>
            )}
            {hasAvailableAppUpdate && (
              <div
                data-testid="sidebar-app-update-action"
                className={cn(
                  'flex shrink-0',
                  !separateActions && 'absolute right-0.5 top-1/2 -translate-y-1/2'
                )}
              >
                <SidebarAppUpdateButton onBeforeInstall={() => setMenuOpen(false)} />
              </div>
            )}
            <PopoverContent
              {...portalTheme}
              aria-label={settingsLabel}
              side="top"
              align={separateActions && !inStatusBar ? 'end' : 'start'}
              sideOffset={8}
              collisionPadding={8}
              className={cn(portalTheme.className, controlPopup, 'w-72')}
            >
              {showSignedInAccount && (
                <div className="mb-1 flex items-center gap-2 border-b border-border px-2 py-2">
                  {accountContent}
                </div>
              )}
              <DesktopSettingsMenu
                showLogout={usesCloudAccount ? cloud.isConnected : undefined}
                onShowUpdateError={(error, retry) => {
                  setMenuOpen(false)
                  setUpdateFailure({ error, retry })
                }}
                onOpenSettings={openSettings}
                accountTools={
                  inStatusBar &&
                  menuOpen && (
                    <SidebarTools placement="account-menu" onSelect={() => setMenuOpen(false)} />
                  )
                }
                onOpenImpersonation={
                  cloud.impersonate
                    ? () => {
                        setMenuOpen(false)
                        setImpersonationOpen(true)
                      }
                    : undefined
                }
                onOpenAbout={() => {
                  setMenuOpen(false)
                  onOpenSettings({ settingsPage: 'about' })
                }}
                onLogout={() => {
                  setMenuOpen(false)
                  if (usesCloudAccount) {
                    cloud.disconnect()
                    return
                  }
                  onLogout()
                }}
              />
            </PopoverContent>
          </div>
        </div>
      </Popover>

      {updateFailure && (
        <AppUpdateErrorDetailsDialog
          open
          error={updateFailure.error}
          onClose={() => setUpdateFailure(null)}
          onRetry={async () => {
            setUpdateFailure(null)
            await updateFailure.retry()
          }}
        />
      )}

      {impersonationOpen && cloud.impersonate && cloud.user && cloud.apiBaseUrl && (
        <Suspense
          fallback={
            <span role="status" aria-label={t('impersonation.loading')}>
              <Loader2 className="size-4 animate-spin text-text-secondary" />
            </span>
          }
        >
          <ImpersonationDialog
            key={JSON.stringify([cloud.apiBaseUrl, cloud.user.id])}
            actor={cloud.user}
            apiBaseUrl={cloud.apiBaseUrl}
            impersonate={cloud.impersonate}
            onClose={() => setImpersonationOpen(false)}
          />
        </Suspense>
      )}
      {cloudDialogOpen && (
        <CloudConnectionDialog
          open
          onlineCloudDeviceCount={0}
          onClose={() => setCloudDialogOpen(false)}
          onOpenSettings={() => {
            setCloudDialogOpen(false)
            onOpenSettings({ settingsPage: 'connections' })
          }}
        />
      )}
    </>
  )
})

export function WorkspaceSidebarAccount() {
  const { user, onOpenSettings, onLogout } = useSidebarServices()
  return <AccountMenu user={user} onOpenSettings={onOpenSettings} onLogout={onLogout} inStatusBar />
}
