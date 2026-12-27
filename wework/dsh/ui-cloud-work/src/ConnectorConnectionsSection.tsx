import { useDOMEvent } from '@wegent/collaboration/dom-events'
import {
  CONNECTOR_AUTHORIZATION_CHANGED_EVENT,
  CONNECTOR_TOOLS_READY_EVENT,
  type ConnectorAuthorizationChange,
  type ConnectorToolsReady,
  hasPersonalCredentials,
} from '@/api/cloud/connectorApps'
import {
  createConnectorConnectionsSource,
  type ConnectionRow,
  type ConnectorConnectionsProps,
} from './connectorConnectionsSource'
import { ConnectorCredentials } from './ConnectorCredentials'
import { useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

/** Account changes replace the whole session without placing credentials in keys. */
export function ConnectorConnectionsSection(props: ConnectorConnectionsProps) {
  const [scope, setScope] = useState({ ...props, generation: 0 })
  if (scope.apiBaseUrl !== props.apiBaseUrl || scope.token !== props.token) {
    setScope({ ...props, generation: scope.generation + 1 })
  }
  return props.apiBaseUrl && props.token ? (
    <ConnectorConnectionsSession
      key={scope.generation}
      apiBaseUrl={props.apiBaseUrl}
      token={props.token}
    />
  ) : null
}

function ConnectorConnectionsSession({ apiBaseUrl, token }: { apiBaseUrl: string; token: string }) {
  const { t } = useTranslation('common')
  const [source] = useState(() => createConnectorConnectionsSource({ apiBaseUrl, token }))
  const { data, status } = useSyncExternalStore(
    source.subscribe,
    source.getSnapshot,
    source.getSnapshot
  )
  const rows = data?.rows
  useDOMEvent<CustomEvent<ConnectorToolsReady>>('window', CONNECTOR_TOOLS_READY_EVENT, event => {
    if (!data?.waiting.size) return
    const ready = event.detail
    // Scoped updates touch one app. Full publications visit only pending rows.
    const candidates = ready.scope ? [ready.scope] : data.waiting
    for (const slug of candidates) {
      if (ready.has(slug)) data.rows.get(slug)?.toolsReady()
    }
  })
  useDOMEvent<CustomEvent<ConnectorAuthorizationChange>>(
    'window',
    CONNECTOR_AUTHORIZATION_CHANGED_EVENT,
    event => {
      const { slug } = event.detail ?? {}
      const row = slug && rows?.get(slug)
      if (row) void row.reload()
      else void source.reload()
    }
  )
  return (
    <section
      className="rounded-lg border border-border bg-background p-5"
      data-testid="connector-connections-section"
    >
      <h2 className="mb-4 text-sm font-semibold text-text-primary">
        {t('workbench.connector_connections_title')}
      </h2>
      {status === 'error' ? (
        <div className="mb-3 flex items-center justify-between gap-3">
          <p
            className="text-sm text-destructive"
            role="alert"
            data-testid="connector-connections-error"
          >
            {t('workbench.connector_connections_load_failed')}
          </p>
          <Button
            variant="outline"
            size="sm"
            data-testid="connector-connections-retry"
            onClick={() => void source.reload()}
          >
            {t('workbench.retry')}
          </Button>
        </div>
      ) : null}
      {!rows && status !== 'error' ? (
        <div className="py-6 text-center text-sm text-text-secondary">{t('common.loading')}</div>
      ) : !rows?.size ? (
        status !== 'error' && (
          <div className="py-6 text-center text-sm text-text-secondary">
            {t('workbench.connector_connections_empty')}
          </div>
        )
      ) : (
        <div className="divide-y divide-border/60">
          {Array.from(rows, ([slug, row]) => (
            <Connection
              key={slug}
              source={row}
              reloadCatalog={status === 'loading' ? undefined : source.reload}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function Connection({
  source,
  reloadCatalog,
}: {
  source: ConnectionRow
  reloadCatalog?: () => Promise<void>
}) {
  const { t } = useTranslation('common')
  const { app, pending, error, syncPending, reading } = useSyncExternalStore(
    source.subscribe,
    source.getSnapshot,
    source.getSnapshot
  )
  // A scoped read can lose the app when the administrator withdraws access.
  // Replace the form with a retry that refreshes membership, including the empty state.
  if (!app)
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-3 py-3 text-sm text-destructive"
      >
        {t('workbench.connector_credentials_changed')}
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={`reload-connector-catalog-${source.slug}`}
          disabled={!reloadCatalog}
          onClick={reloadCatalog}
        >
          {t('workbench.retry')}
        </Button>
      </div>
    )
  const expired = app.connection.status === 'expired'
  const personal = hasPersonalCredentials(app)
  const busy = reading || pending !== null
  const authorizing = pending === 'authorize'
  const updateConnection = source.updateConnection
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
      data-testid={`connector-connection-${app.slug}`}
    >
      <div className="min-w-0 grow basis-40">
        <p className="truncate text-sm font-medium text-text-primary">{app.name}</p>
        <p className="mt-1 text-xs text-text-secondary">
          {t(statusLabel(app.connection.status, personal))}
        </p>
        {error || syncPending ? (
          <p role="alert" className="mt-1 text-sm text-destructive">
            {error?.(t) ?? t('workbench.connector_credentials_sync_pending')}
            <Button
              type="button"
              variant="link"
              size="sm"
              data-testid={`retry-connector-${app.slug}`}
              disabled={busy}
              onClick={() => void (error ? source.reload() : source.synchronize())}
            >
              {t('workbench.retry')}
            </Button>
          </p>
        ) : null}
        {authorizing ? (
          <p className="mt-1 break-words text-xs text-text-secondary" role="status">
            {t('workbench.plugins_finish_connecting_in_browser', { name: app.name })}
          </p>
        ) : null}
      </div>
      <div className="flex max-w-full flex-wrap gap-2">
        {personal ? (
          <ConnectorCredentials
            key={app.credential_revision}
            disabled={busy}
            app={app}
            onChange={(app, change) => source.changeCredentials(app, change, t)}
          />
        ) : null}
        {expired && app.auth_type === 'oauth2' ? (
          <Button
            variant="outline"
            size="sm"
            data-testid={`connector-refresh-${app.slug}`}
            aria-busy={busy}
            disabled={busy}
            onClick={() => void updateConnection(app, 'refresh')}
          >
            {busy ? t('common.loading') : t('workbench.connector_refresh')}
          </Button>
        ) : null}
        {app.connection.status !== 'connected' && app.auth_type === 'oauth2' ? (
          <Button
            size="sm"
            data-testid={`connector-authorize-${app.slug}`}
            aria-busy={busy}
            disabled={busy}
            onClick={() => void updateConnection(app, 'authorize')}
          >
            {t('workbench.plugins_connector_auth_action')}
          </Button>
        ) : null}
        {authorizing ? (
          <Button
            variant="outline"
            size="sm"
            data-testid={`connector-cancel-authorization-${app.slug}`}
            onClick={source.cancelAuthorization}
          >
            {t('workbench.cancel')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function statusLabel(status: string, personal: boolean) {
  if (status === 'connected')
    return personal
      ? 'workbench.connector_credentials_saved'
      : 'workbench.connector_connection_connected'
  if (status === 'expired')
    return personal
      ? 'workbench.connector_credentials_expired'
      : 'workbench.connector_connection_expired'
  return personal
    ? 'workbench.connector_credentials_needed'
    : 'workbench.connector_connection_not_authorized'
}
