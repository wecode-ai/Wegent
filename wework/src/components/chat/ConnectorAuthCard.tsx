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
import { gitlabVerificationUrl, isGitlabCliTarget } from '@/api/local/gitlabCli'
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
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ExternalLink, Loader2, QrCode } from 'lucide-react'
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
  const deviceCli = githubCli || isGitlabCliTarget(target)
  const prefix = githubCli ? 'github-cli' : 'gitlab-cli'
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
    !error && status?.status === 'waiting_browser'
      ? githubCli
        ? githubVerificationUrl(status.verificationUrl, status.userCode)
        : gitlabVerificationUrl(target, status.verificationUrl)
      : null

  const handleCancel = () => {
    cancelActiveSession()
    onCancel?.()
  }

  return (
    <div
      className="mb-3 max-w-md rounded-2xl border bg-background p-4 shadow-sm"
      data-testid="connector-auth-card"
    >
      <div className="mb-3">
        <h3 className="text-sm font-semibold">
          {title ||
            (usesBrowser
              ? t('workbench.plugins_local_browser_title', '在浏览器中授权')
              : t('workbench.plugins_local_qr_title', '扫码登录'))}
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          {description ||
            t(
              'workbench.connector_auth_description',
              '登录完成后会自动继续当前任务，无需在对话里输入“继续”。'
            )}
        </p>
      </div>
      <div className="flex flex-col items-center gap-3 rounded-xl bg-muted/30 p-4">
        {deviceCli ? (
          <div
            className="flex flex-col items-center gap-3 text-center"
            data-testid={`${prefix}-auth`}
          >
            <p className="text-sm">
              {t(
                githubCli
                  ? 'workbench.github_cli_login_description'
                  : 'standIn.git.gitlab_login_description'
              )}
            </p>
            {status?.userCode ? (
              <code className="select-text text-code" data-testid={`${prefix}-device-code`}>
                {status.userCode}
              </code>
            ) : null}
            {!loginRequested ? (
              <Button data-testid={`${prefix}-login`} onClick={() => setLoginRequested(true)}>
                {t(githubCli ? 'workbench.github_cli_login' : 'standIn.git.login')}
              </Button>
            ) : verificationUrl ? (
              <Button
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
                {t('workbench.github_cli_open_browser')}
              </Button>
            ) : busy || !status ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : null}
            {openFailed ? (
              <p className="text-sm text-destructive" role="alert">
                {t('workbench.github_cli_browser_failed')}
              </p>
            ) : null}
          </div>
        ) : usesBrowser ? (
          <div
            className="flex h-52 w-52 flex-col items-center justify-center gap-3 rounded-lg border border-dashed bg-background"
            data-testid="connector-auth-browser"
          >
            {status?.status === 'waiting_browser' ? (
              <ExternalLink className="h-7 w-7 text-muted-foreground" />
            ) : busy || !status ? (
              <Loader2 className="h-7 w-7 animate-spin text-muted-foreground" />
            ) : (
              <ExternalLink className="h-7 w-7 text-muted-foreground" />
            )}
          </div>
        ) : qrSrc && !error ? (
          <img
            src={qrSrc}
            alt="Login QR code"
            className="h-52 w-52 rounded-lg bg-white p-2"
            data-testid="connector-auth-qr"
          />
        ) : error ? (
          <div className="flex h-52 w-52 flex-col items-center justify-center gap-2 rounded-lg border border-dashed bg-background p-3 text-center">
            <QrCode className="h-7 w-7 text-muted-foreground" />
            <p className="text-xs text-destructive" data-testid="connector-auth-error">
              {error}
            </p>
          </div>
        ) : (
          <div className="flex h-52 w-52 items-center justify-center rounded-lg border border-dashed bg-background">
            <Loader2 className="h-7 w-7 animate-spin text-muted-foreground" />
          </div>
        )}
        {!deviceCli || loginRequested ? (
          <div className="flex items-center gap-2 text-sm" role="status">
            {usesBrowser ? (
              <ExternalLink className="h-4 w-4 text-muted-foreground" />
            ) : (
              <QrCode className="h-4 w-4 text-muted-foreground" />
            )}
            <span>
              {githubCli && status?.errorCode
                ? t(`workbench.${status.errorCode}`, {
                    defaultValue: t('workbench.gh_login_failed'),
                  })
                : statusText}
            </span>
          </div>
        ) : null}
      </div>
      <div className="mt-3 flex justify-end gap-2">
        {canRetry ? (
          <ControlButton
            variant="unstyled"
            type="button"
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            data-testid="connector-auth-retry"
            onClick={retry}
          >
            {usesBrowser
              ? t('workbench.plugins_local_browser_retry', '重新授权')
              : t('workbench.retry', '重试')}
          </ControlButton>
        ) : null}
        {onCancel ? (
          <ControlButton
            variant="unstyled"
            type="button"
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            data-testid="connector-auth-cancel"
            onClick={handleCancel}
          >
            {t('common.cancel', '取消')}
          </ControlButton>
        ) : null}
      </div>
    </div>
  )
}
