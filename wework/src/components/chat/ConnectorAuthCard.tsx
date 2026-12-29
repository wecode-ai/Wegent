import {
  authorizeWegentConnector,
  hasPersonalCredentials,
  listWegentConnectorApps,
  notifyConnectorAuthorizationChanged,
  saveWegentConnectorCredentials,
  type WegentConnectorApp,
  connectorAuthorizationErrorMessage,
  waitForConnectorToolCatalog,
} from '@/api/cloud/connectorApps'
import { ApiError } from '@/api/http'
import { ConnectorCredentialDialog } from '@/components/plugins/ConnectorCredentialDialog'
import { githubVerificationUrl, isGithubCliTarget } from '@/api/local/githubCli'
import { isGitlabCliTarget } from '@wegent/chat-core/git-access'
import { gitlabVerificationUrl } from '@/api/local/gitlabCli'
import type {
  LocalConnectorAuthResult,
  LocalConnectorAuthTarget,
  LocalConnectorAuthTransport,
} from '@/api/local/localConnectorAuth'
import { connectorDisplayName } from '@/components/plugins/connectorDisplayName'
import { Button } from '@/components/ui/button'
import {
  ConnectorSyncAbortedError,
  waitForLocalConnectorSync,
} from '@/features/cloud-connection/connectorAppSync'
import { useLocalConnectorAuthSession } from '@/features/plugins/useLocalConnectorAuthSession'
import { useTranslation } from '@/hooks/useTranslation'
import { openConnectorAuthorizationWindow } from '@/lib/connector-authorization-window'
import { openExternalUrl } from '@/lib/external-links'
import { isLocalFirstAppRuntime } from '@/lib/runtime-mode'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  CircleAlert,
  Clock3,
  ExternalLink,
  KeyRound,
  Loader2,
  QrCode,
  Smartphone,
} from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'

interface ConnectorAuthCardProps {
  transport?: LocalConnectorAuthTransport
  target: LocalConnectorAuthTarget
  title?: string
  description?: string
  onSuccess: (result: LocalConnectorAuthResult) => void
  onCancel?: () => void
}

interface CloudConnectorAuthCardProps {
  configurationName?: string
  slug: string
  apiBaseUrl?: string | null
  token?: string | null
  onSuccess: () => void
  onCancel?: () => void
}

/**
 * Authorization card for an administrator-published Wegent connector app.
 *
 * Resolve the authorization method against the signed-in user's catalog.
 * The model can name an application but cannot supply a credential form.
 */
export function CloudConnectorAuthCard({
  configurationName,
  slug,
  apiBaseUrl,
  token,
  onSuccess,
  onCancel,
}: CloudConnectorAuthCardProps) {
  const { t } = useTranslation('common')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [personal, setPersonal] = useState<WegentConnectorApp>()
  const [identity, setIdentity] = useState({ apiBaseUrl, token, slug })
  if (identity.apiBaseUrl !== apiBaseUrl || identity.token !== token || identity.slug !== slug) {
    setIdentity({ apiBaseUrl, token, slug })
    setPersonal(undefined)
    setBusy(false)
    setError(null)
  }
  // One attempt owns one account/backend identity. Changing any of them, or
  // unmounting the card, ends the attempt: its pending poll, catalog wait and
  // local sync must not configure or resume against the next identity.
  const attemptGenerationRef = useRef(0)
  useLayoutEffect(() => {
    attemptGenerationRef.current += 1
    return () => {
      attemptGenerationRef.current += 1
    }
  }, [apiBaseUrl, token, slug])

  const authorize = async (fields?: Record<string, string>): Promise<string | undefined> => {
    if (!apiBaseUrl || !token) {
      setError(t('workbench.plugins_connector_cloud_required'))
      return
    }
    const generation = attemptGenerationRef.current
    const isCurrentAttempt = () => attemptGenerationRef.current === generation
    setBusy(true)
    setError(null)
    try {
      let sync: Promise<boolean> | undefined
      if (fields && personal && hasPersonalCredentials(personal)) {
        try {
          await saveWegentConnectorCredentials(
            apiBaseUrl,
            token,
            slug,
            personal.credential_revision,
            fields
          )
        } catch (cause) {
          if (!isCurrentAttempt()) return
          if (cause instanceof ApiError && [404, 409].includes(cause.status)) {
            setError(t('workbench.connector_credentials_changed'))
            return
          }
          return t('workbench.connector_credentials_save_error')
        }
        sync = notifyConnectorAuthorizationChanged(slug)
        if (!isCurrentAttempt()) return
        setPersonal(undefined)
      } else {
        const apps = await listWegentConnectorApps(apiBaseUrl, token, undefined, slug)
        if (!isCurrentAttempt()) return
        const app = apps.find(item => item.slug === slug)
        if (app && hasPersonalCredentials(app)) {
          setPersonal(app)
          return
        }
        if (app?.auth_type !== 'oauth2') {
          setError(t('workbench.connector_credentials_changed'))
          return
        }
        const connection = await authorizeWegentConnector(
          apiBaseUrl,
          token,
          slug,
          openConnectorAuthorizationWindow,
          {
            isCurrent: isCurrentAttempt,
            onSync: pending => {
              sync = pending
            },
          }
        )
        if (!isCurrentAttempt()) return
        if (connection.status !== 'connected') {
          setError(t('workbench.plugins_connector_auth_failed', { name: slug }))
          return
        }
      }
      // The local receipt already verifies the server's callable directory.
      const ready = isLocalFirstAppRuntime()
        ? await waitForLocalConnectorSync({ sync, slug, isCurrent: isCurrentAttempt })
        : await waitForConnectorToolCatalog(apiBaseUrl, token, slug, {
            isCurrent: isCurrentAttempt,
          })
      if (!isCurrentAttempt()) return
      if (!ready) {
        setError(t('workbench.plugins_connector_sync_timeout', { name: slug }))
        return
      }
      onSuccess()
    } catch (cause) {
      // A cancelled attempt is not an error: the card is gone or now belongs
      // to another identity.
      if (!isCurrentAttempt() || cause instanceof ConnectorSyncAbortedError) return
      if ((cause as { name?: unknown } | null)?.name === 'AbortError') return
      setError(connectorAuthorizationErrorMessage(cause, connectorDisplayName(slug), t))
    } finally {
      if (isCurrentAttempt()) setBusy(false)
    }
  }

  return (
    <div
      className="mb-3 max-w-md rounded-2xl border bg-background p-4 shadow-sm"
      data-testid="cloud-connector-auth-card"
    >
      {personal && (
        <ConnectorCredentialDialog
          app={personal}
          pending={busy}
          onSave={authorize}
          onClose={() => setPersonal(current => (current === personal ? undefined : current))}
        />
      )}
      <div className="mb-3">
        <h3 className="text-sm font-semibold">
          {t('workbench.plugins_connector_auth_title', { name: configurationName ?? slug })}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {configurationName
            ? t('workbench.connector_config_description')
            : t('workbench.connector_auth_description')}
        </p>
      </div>
      <div className="flex flex-col items-center gap-3 rounded-xl bg-muted/30 p-4">
        <Button
          type="button"
          data-testid="cloud-connector-auth-authorize"
          onClick={() => void authorize()}
          disabled={busy}
        >
          {busy ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <ExternalLink className="mr-2 h-4 w-4" />
          )}
          {busy ? t('common.loading') : t('workbench.connector_connect_app')}
        </Button>
        {error ? (
          <p
            className="text-xs text-destructive"
            role="alert"
            data-testid="cloud-connector-auth-error"
          >
            {error}
          </p>
        ) : null}
      </div>
      {onCancel ? (
        <div className="mt-3 flex justify-end">
          <ControlButton
            variant="unstyled"
            type="button"
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            data-testid="cloud-connector-auth-cancel"
            onClick={onCancel}
          >
            {t('workbench.cancel', '取消')}
          </ControlButton>
        </div>
      ) : null}
    </div>
  )
}

export function ConnectorAuthCard(props: ConnectorAuthCardProps) {
  return (
    <ConnectorAuthCardSession
      key={`${props.target.pluginKey}:${props.target.connectorSlug}`}
      {...props}
    />
  )
}

function LoginQrPopover({ src, anchor }: { src: string; anchor: HTMLElement }) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(true)
  return (
    <Popover modal={false} open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button type="button" size="sm" data-testid="connector-auth-qr-toggle" />}
      >
        {t(open ? 'workbench.connector_qr_hide' : 'workbench.connector_qr_show')}
      </PopoverTrigger>
      <PopoverContent
        anchor={anchor}
        align="end"
        side="top"
        initialFocus="none"
        finalFocus="none"
        aria-label={t('workbench.connector_qr_alt')}
        data-testid="connector-auth-qr-popover"
        className="w-52 p-2 text-center"
      >
        <img
          src={src}
          alt={t('workbench.connector_qr_alt')}
          className="mx-auto aspect-square w-full rounded-lg bg-white object-contain p-1"
          data-testid="connector-auth-qr"
        />
        <p className="pb-1 text-sm text-text-secondary">
          {t('workbench.connector_qr_instruction')}
        </p>
      </PopoverContent>
    </Popover>
  )
}

function ConnectorAuthCardSession({
  target,
  title,
  description,
  onSuccess,
  onCancel,
  transport,
}: ConnectorAuthCardProps) {
  const { t } = useTranslation('common')
  const githubCli = isGithubCliTarget(target)
  const gitlabCli = isGitlabCliTarget(target)
  const deviceCli = githubCli || gitlabCli
  const prefix = githubCli ? 'github-cli' : gitlabCli ? 'gitlab-cli' : null
  const [loginRequested, setLoginRequested] = useState(!deviceCli)
  const [openFailed, setOpenFailed] = useState(false)
  const {
    status,
    error,
    busy,
    usesBrowser,
    statusText,
    qrSrc,
    canRetry,
    retry,
    cancelActiveSession,
  } = useLocalConnectorAuthSession({
    enabled: loginRequested,
    target,
    t,
    onSuccess,
    transport,
  })
  const verificationUrl =
    deviceCli && !error && status?.status === 'waiting_browser'
      ? githubCli
        ? githubVerificationUrl(status.verificationUrl, status.userCode)
        : gitlabVerificationUrl(target, status.verificationUrl)
      : null

  const handleCancel = () => {
    cancelActiveSession()
    onCancel?.()
  }

  const [qrAnchor, setQrAnchor] = useState<HTMLDivElement | null>(null)
  const qrLogin = !deviceCli && !usesBrowser
  const image = qrLogin ? qrSrc : null
  const scanned = qrLogin && status?.status === 'scanned'
  const expired = qrLogin && status?.status === 'expired'
  const heading =
    title ||
    (gitlabCli
      ? t('workbench.gitlab_cli_login_title', { host: new URL(target.instance!).host })
      : githubCli
        ? t('workbench.github_cli_login_title')
        : usesBrowser
          ? t('workbench.plugins_local_browser_title')
          : scanned
            ? t('workbench.connector_qr_scanned')
            : t('workbench.plugins_local_qr_title'))
  const message = !loginRequested
    ? (description ?? t('workbench.git_auth_continue'))
    : githubCli && status?.errorCode
      ? t(`workbench.${status.errorCode}`, { defaultValue: t('workbench.gh_login_failed') })
      : verificationUrl && status?.userCode
        ? t('workbench.git_auth_device_instruction')
        : scanned
          ? t('workbench.connector_qr_confirm')
          : image && !status?.hint
            ? t('workbench.git_auth_continue')
            : statusText
  const loading =
    loginRequested &&
    !error &&
    (busy ||
      !status ||
      status.status === 'verifying' ||
      (qrLogin && !image && !scanned && status.status !== 'ok'))
  const Icon = expired
    ? Clock3
    : error
      ? CircleAlert
      : scanned
        ? Smartphone
        : qrLogin
          ? QrCode
          : deviceCli
            ? KeyRound
            : ExternalLink

  return (
    <div
      className="mb-2 w-full rounded-2xl border border-border bg-background px-4 py-3 text-text-primary"
      ref={image ? setQrAnchor : undefined}
      data-testid="connector-auth-card"
    >
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-3"
        data-testid={prefix ? `${prefix}-auth` : undefined}
      >
        <div className="flex min-w-0 flex-1 basis-48 items-center gap-3">
          <div
            className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted text-text-secondary"
            data-testid={!deviceCli && usesBrowser ? 'connector-auth-browser' : undefined}
          >
            {loading ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Icon className="size-4" aria-hidden="true" />
            )}
          </div>
          <div
            className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]"
            role="status"
            aria-atomic="true"
          >
            <h3 className="text-sm font-semibold">{heading}</h3>
            <p
              className={
                error && !expired && status?.status !== 'cancelled'
                  ? 'text-sm text-destructive'
                  : 'text-sm text-text-secondary'
              }
              data-testid={
                error ? 'connector-auth-error' : scanned ? 'connector-auth-scanned' : undefined
              }
            >
              {message}
            </p>
            {prefix && status?.userCode && !canRetry && status.status !== 'ok' ? (
              <code
                className="select-text text-code font-medium"
                data-testid={`${prefix}-device-code`}
              >
                {status.userCode}
              </code>
            ) : null}
            {openFailed ? (
              <p className="text-sm text-destructive" role="alert">
                {t('workbench.github_cli_browser_failed')}
              </p>
            ) : null}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {onCancel && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="connector-auth-cancel"
              onClick={handleCancel}
            >
              {status?.status === 'cancelled' ? t('common.close') : t('common.cancel')}
            </Button>
          )}
          {!loginRequested ? (
            <Button
              type="button"
              size="sm"
              data-testid={`${prefix}-login`}
              onClick={() => setLoginRequested(true)}
            >
              {t(githubCli ? 'workbench.github_cli_login' : 'workbench.gitlab_cli_login')}
            </Button>
          ) : canRetry ? (
            <Button
              type="button"
              size="sm"
              data-testid="connector-auth-retry"
              onClick={() => {
                setOpenFailed(false)
                retry()
              }}
            >
              {qrLogin
                ? t('workbench.plugins_local_qr_refresh')
                : t('workbench.plugins_local_browser_retry')}
            </Button>
          ) : image && qrAnchor ? (
            <LoginQrPopover src={image} anchor={qrAnchor} />
          ) : verificationUrl ? (
            <Button
              type="button"
              size="sm"
              data-testid={`${prefix}-open-browser`}
              onClick={async () => {
                setOpenFailed(false)
                try {
                  const opened = await openExternalUrl(verificationUrl, { target: 'system' })
                  if (opened === false) setOpenFailed(true)
                } catch {
                  setOpenFailed(true)
                }
              }}
            >
              {t(
                githubCli
                  ? 'workbench.github_cli_open_browser'
                  : 'workbench.gitlab_cli_open_browser'
              )}
              <ExternalLink aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
