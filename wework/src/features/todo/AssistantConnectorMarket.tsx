import {
  createAssistantConnectorClient,
  type AssistantConnector,
  type AssistantConnectorClient,
  type AssistantConnectorOffer,
} from '@/api/cloud/assistantConnectors'
import { hasPersonalCredentials } from '@/api/cloud/connectorApps'
import { ApiError } from '@/api/http'
import type { StandInRole } from '@/api/personalStandIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { ConnectorCredentialDialog } from '@/components/plugins/ConnectorCredentialDialog'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useTranslation } from '@/hooks/useTranslation'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Check } from 'lucide-react'
import { useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AssistantConnectorDirectory } from './AssistantConnectorDirectory'
import { AssistantConnectorWatches, WatchTargets } from './AssistantConnectorWatches'
import { StandInCloudConnectionPrompt } from './StandInCloudConnectionPrompt'
import { connectorToolLabel, connectorWatchIndex } from './standInConnectionSettingsModel'

interface AssistantSettings {
  disabled: boolean
  summary: boolean
  role: StandInRole
  savedConnections?: StandInRole['connections']
  onChange(role: StandInRole): void
  onBrowse(): void
}

export function AssistantConnectorMarket({
  assistantId,
  userId,
  ...settings
}: AssistantSettings & {
  assistantId: string
  userId: number
}) {
  const { t } = useTranslation('common')
  const cloud = useContext(CloudConnectionContext)
  const api = cloud?.apiBaseUrl
  const lifetime = cloud?.accountSession?.signal
  const currentToken = cloud?.getTokenForAccount
  const fixedToken = currentToken ? null : cloud?.token
  const client = useMemo(
    () =>
      api &&
      createAssistantConnectorClient(
        api,
        assistantId,
        () => (currentToken ? currentToken(api, userId) : (fixedToken ?? null)),
        lifetime
      ),
    [api, assistantId, userId, currentToken, fixedToken, lifetime]
  )
  if (!cloud?.isConnected || !client)
    return settings.summary ? null : <StandInCloudConnectionPrompt />
  if (cloud.user?.id !== userId || lifetime?.aborted) {
    return settings.summary ? null : <p role="alert">{t('standIn.market.accountChanged')}</p>
  }
  return <Market key={JSON.stringify([api, userId, assistantId])} {...settings} client={client} />
}

type Section = 'all' | 'installed'

/** Keep the current summary visible while loading watch schemas for the editor only. */
function createInstallations(client: AssistantConnectorClient) {
  let editing = false
  const list = createAsyncResource('assistant-connectors', signal => client.list(signal, editing))
  const ensureWatches = () => {
    const { data, status } = list.getSnapshot()
    if (editing && status === 'ready' && !data?.includeWatches) void list.reload()
  }
  return {
    ...list,
    subscribe(listener: () => void, showWatches: boolean) {
      editing = showWatches
      const stop = list.subscribe(listener)
      ensureWatches()
      return stop
    },
    add(item: AssistantConnector, hasDraftWatches: boolean) {
      list.update(previous => ({
        items: new Map(previous?.items).set(item.piece, item),
        includeWatches: (!previous?.items.size && !hasDraftWatches) || !!previous?.includeWatches,
      }))
      // A mutation cancels an in-flight list request, including a tab's schema upgrade.
      ensureWatches()
    },
  }
}

function Market({
  client,
  disabled,
  summary,
  role,
  savedConnections,
  onChange,
  onBrowse,
}: AssistantSettings & { client: AssistantConnectorClient }) {
  const { t } = useTranslation('common')
  const [section, setSection] = useState<Section>('all')
  const [latest, setLatest] = useState<string>()
  const editing = !summary && section === 'installed'
  const list = useMemo(() => createInstallations(client), [client])
  const subscribe = useCallback(
    (listener: () => void) => list.subscribe(listener, editing),
    [list, editing]
  )
  const { data: result, status } = useSyncExternalStore(subscribe, list.getSnapshot)
  const data = result?.items
  const ready = status === 'ready' && !disabled
  // Removing a draft does not stop its saved subscription until settings are saved.
  const saved = connectorWatchIndex(savedConnections)
  const draft = connectorWatchIndex(role.connections)
  const removedTargets = useMemo(() => {
    if (!editing || status !== 'ready' || !result?.includeWatches || !draft?.size) return []
    // A reinstall of the same piece has a different slug and must not inherit old watches.
    const missing = new Map(draft)
    for (const { app } of result.items.values()) missing.delete(app.slug)
    return Array.from(missing.values()).flat()
  }, [draft, editing, result, status])
  const manage = (piece: string) => {
    setLatest(piece)
    setSection('installed')
    if (summary) onBrowse()
  }
  const installed = async (offer: AssistantConnectorOffer, tools: string[]) => {
    const current = list.getSnapshot()
    if (
      !ready ||
      !list.hasSubscribers() ||
      current.status !== 'ready' ||
      current.data?.items.has(offer.piece)
    )
      return
    const item = await client.install(offer, tools)
    if (!list.hasSubscribers()) return
    list.add(item, !!draft?.size)
    setLatest(item.piece)
    setSection('installed')
  }
  const ordered = useMemo(() => {
    if (!data) return []
    const first = latest && data.get(latest)
    return first
      ? [first, ...Array.from(data.values()).filter(item => item !== first)]
      : Array.from(data.values())
  }, [data, latest])
  if (summary && status === 'ready' && !data?.size) return null
  return (
    <div
      className="space-y-3"
      data-testid={summary ? 'assistant-market-summary' : 'assistant-connector-market'}
    >
      {summary ? (
        <h4 className="px-2 text-sm font-medium">{t('standIn.market.installedTitle')}</h4>
      ) : (
        <>
          <p className="text-sm text-text-secondary">{t('standIn.market.scope')}</p>
          <SegmentedControl<Section>
            label={t('standIn.market.title')}
            value={section}
            options={[
              { value: 'all', label: t('standIn.market.all'), testId: 'assistant-market-all' },
              {
                value: 'installed',
                label: t('standIn.market.installed'),
                testId: 'assistant-market-installed',
              },
            ]}
            onChange={setSection}
            className="md:w-full"
          />
        </>
      )}
      {status === 'error' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          {t('standIn.market.listFailed')}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="text-text-primary"
            data-testid="assistant-market-list-retry"
            onClick={() => void list.reload()}
          >
            {t('standIn.workspace.connection_retry')}
          </Button>
        </div>
      )}
      {!summary && section === 'all' ? (
        <AssistantConnectorDirectory
          client={client}
          disabled={!ready}
          installed={data}
          onInstall={installed}
          onManage={manage}
          onChanged={() => void list.reload()}
        />
      ) : (
        <>
          {status === 'loading' && (
            <p role="status" className="text-sm">
              {t('common.loading')}
            </p>
          )}
          {removedTargets.length > 0 && (
            <section className="space-y-2 px-2" data-testid="assistant-watch-removed">
              <h4 className="text-base font-medium">{t('standIn.watch.removed')}</h4>
              <p className="text-sm text-text-secondary">{t('standIn.watch.removedHint')}</p>
              <WatchTargets
                role={role}
                disabled={disabled}
                onChange={onChange}
                targets={removedTargets}
                testId="assistant-watch-removed-targets"
              />
            </section>
          )}
          {status === 'ready' && !data?.size && !removedTargets.length && (
            <div className="space-y-2 py-3 text-sm text-text-secondary">
              <p>{t('standIn.market.empty')}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="assistant-market-browse"
                onClick={() => setSection('all')}
              >
                {t('standIn.market.browse')}
              </Button>
            </div>
          )}
          <ul className="divide-y divide-border px-2">
            {ordered.map(item => (
              <InstalledConnector
                key={item.app.slug}
                item={item}
                client={client}
                highlight={!summary && latest === item.piece}
                disabled={!ready}
                role={role}
                onChange={onChange}
                watched={!!draft?.has(item.app.slug) || !!saved?.has(item.app.slug)}
                onManage={summary ? () => manage(item.piece) : undefined}
                isCurrent={() =>
                  list.hasSubscribers() &&
                  list.getSnapshot().status === 'ready' &&
                  list.getSnapshot().data?.items.get(item.piece) === item
                }
                reload={list.reload}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

type Action = 'credentials' | 'disconnect' | 'remove'

function InstalledConnector({
  item,
  client,
  disabled,
  highlight,
  role,
  onChange,
  watched,
  onManage,
  isCurrent,
  reload,
}: {
  item: AssistantConnector
  client: AssistantConnectorClient
  disabled: boolean
  highlight: boolean
  role: StandInRole
  onChange(role: StandInRole): void
  watched: boolean
  onManage?: () => void
  isCurrent(): boolean
  reload(): Promise<void>
}) {
  const { t } = useTranslation('common')
  const { app, piece, tools } = item
  const [intent, setIntent] = useState<{ action: Action; target: AssistantConnector }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const pending = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useFocusRequest(heading, piece, { enabled: highlight })
  const personal = hasPersonalCredentials(app)
  const connected = app.connection.status === 'connected'
  const expired = app.connection.status === 'expired'
  const ready = app.auth_type === 'none' || connected
  const status = ready
    ? 'ready'
    : expired
      ? 'expired'
      : personal
        ? 'needsCredentials'
        : 'unavailable'
  const open = (action: Action) => {
    if (disabled || pending.current || !isCurrent()) return
    if (action === 'remove' && watched) return
    setError(undefined)
    setIntent({ action, target: item })
  }
  const close = () => {
    if (!pending.current) setIntent(undefined)
  }
  const confirm = async (fields?: Record<string, string>) => {
    if (pending.current || !intent || disabled) return t('common.loading')
    if (intent.action === 'remove' && watched) return t('standIn.market.stopWatching')
    if (intent.target !== item || !isCurrent()) return t('workbench.connector_credentials_changed')
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      if (intent.action === 'credentials' && fields) await client.saveCredentials(app, fields)
      else if (intent.action === 'disconnect') await client.disconnect(app.slug)
      else if (intent.action === 'remove') await client.remove(app.slug)
      else return t('workbench.connector_credentials_required')
      setIntent(undefined)
      await reload()
    } catch (cause) {
      if (cause instanceof ApiError && [404, 409].includes(cause.status)) {
        void reload()
        return t('workbench.connector_credentials_changed')
      }
      return t(
        intent.action === 'credentials'
          ? 'workbench.connector_credentials_save_error'
          : intent.action === 'disconnect'
            ? 'workbench.connector_credentials_disconnect_error'
            : 'standIn.market.removeFailed'
      )
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const removing = intent?.action === 'remove'
  return (
    <li className="space-y-2 py-3" data-testid={`assistant-market-app-${piece}`}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h4 className="min-w-0 break-words text-base font-medium" ref={heading} tabIndex={-1}>
          {app.name}
        </h4>
        <span
          className="break-words text-xs text-text-secondary"
          data-testid={`assistant-market-version-${piece}`}
        >
          {t('standIn.market.version', { version: item.version })}
        </span>
      </div>
      <p className="break-words text-sm text-text-secondary">
        {t('standIn.market.selectedTools', {
          tools: tools.map(name => connectorToolLabel(t, name, item.titles?.[name])).join(' · '),
        })}
      </p>
      <p
        className="flex items-start gap-1 text-sm text-text-secondary"
        role="status"
        data-testid={`assistant-market-status-${piece}`}
      >
        {ready && <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0" />}
        {t(`standIn.market.${status}`)}
      </p>
      <div className="flex flex-wrap items-center gap-1">
        {onManage && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || busy}
            data-testid={`assistant-market-manage-${piece}`}
            onClick={onManage}
          >
            {t('standIn.market.manage')}
          </Button>
        )}
        {personal && (
          <Button
            type="button"
            size="sm"
            variant={ready ? 'outline' : 'primary'}
            data-testid={`assistant-market-credentials-${piece}`}
            disabled={disabled || busy}
            onClick={() => open('credentials')}
          >
            {t(
              connected || expired
                ? 'workbench.connector_credentials_replace'
                : 'workbench.connector_credentials_add'
            )}
          </Button>
        )}
        {app.auth_type !== 'none' && (connected || expired) && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={disabled || busy}
            data-testid={`assistant-market-disconnect-${piece}`}
            onClick={() => open('disconnect')}
          >
            {t('standIn.market.disconnect')}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="destructive-ghost"
          disabled={disabled || busy || watched}
          data-testid={`assistant-market-remove-${piece}`}
          onClick={() => open('remove')}
        >
          {t('standIn.market.remove')}
        </Button>
      </div>
      {watched && (
        <p
          className="text-sm text-text-secondary"
          data-testid={`assistant-market-watched-${piece}`}
        >
          {t('standIn.market.stopWatching')}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!onManage && (ready || watched) && (
        <AssistantConnectorWatches
          role={role}
          onChange={onChange}
          item={item}
          disabled={disabled || busy}
        />
      )}
      {intent?.action === 'credentials' && (
        <ConnectorCredentialDialog
          app={intent.target.app}
          pending={busy}
          onClose={close}
          onSave={confirm}
        />
      )}
      {intent && intent.action !== 'credentials' && (
        <ConfirmDialog
          open
          destructive
          focusCancel
          title={t(
            removing
              ? 'standIn.market.removeTitle'
              : 'workbench.connector_credentials_disconnect_title',
            { name: app.name }
          )}
          description={t(
            removing
              ? 'standIn.market.removeHint'
              : 'workbench.connector_credentials_disconnect_hint'
          )}
          confirmLabel={t(removing ? 'standIn.market.remove' : 'standIn.market.disconnect')}
          cancelLabel={t('common.cancel')}
          confirmTestId={`assistant-market-confirm-${intent.action}`}
          cancelTestId="assistant-market-cancel"
          confirmDisabled={busy || disabled}
          onClose={close}
          onConfirm={async () => {
            const failure = await confirm()
            if (failure) {
              setIntent(undefined)
              setError(failure)
            }
          }}
        />
      )}
    </li>
  )
}
