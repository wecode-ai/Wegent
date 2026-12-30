import type { ConnectionProviderDescriptor, StandInExecutorApi } from '@/api/standIn'
import { Button } from '@/components/ui/button'
import { ConnectionProviderStatus } from '@/features/todo/ConnectionProviderStatus'
import { StandInGitConnections } from '@/features/todo/StandInGitConnections'
import { StandInSourceConnections } from '@/features/todo/StandInSourceConnections'
import {
  createConnectionSettingsModel,
  invalidateDeviceCatalog,
  isConnectionProviderBlocked,
} from '@/features/todo/standInConnectionSettingsModel'
import { EMAIL_PROVIDER } from '@/features/todo/standInEmailConnectionsModel'
import { GIT_CONNECTION_PREFIX } from '@/features/todo/standInGitConnectionsModel'
import { useTranslation } from '@/hooks/useTranslation'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { InventoryList } from './Inventory'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { RefreshCw } from 'lucide-react'

interface Props {
  api: StandInExecutorApi
  deviceId: string
  localDeviceId: string
  deviceName: string
}

type Model = ReturnType<typeof createConnectionSettingsModel>

// A ready mailbox provider only proves the service is running. List configured
// addresses, without fetching server settings or treating them as verified logins.
function Mailboxes({ api, deviceId, deviceName }: Props) {
  const { t } = useTranslation('common')
  const [cursor, setCursor] = useState<string>()
  const mailboxes = useMemo(
    () =>
      createAsyncResource(deviceId, () =>
        api.searchConnectionResources(deviceId, EMAIL_PROVIDER, 'inbox', '', cursor)
      ),
    [api, deviceId, cursor]
  )
  const { data, status } = useSyncExternalStore(mailboxes.subscribe, mailboxes.getSnapshot)
  const loading = status === 'idle' || status === 'loading'
  return (
    <div className="space-y-2 text-sm">
      {status === 'error' && <p role="alert">{t('standIn.email.email_unavailable')}</p>}
      {data?.items.length === 0 && <p>{t('workbench.device_auth_no_email')}</p>}
      {data && (
        <ul className="space-y-1">
          {data.items.map(item => (
            <li key={item.profile} className="break-all">
              {item.name}
            </li>
          ))}
        </ul>
      )}
      {loading ? (
        <p role="status">{t('common.loading')}</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {cursor && (
            <Button
              variant="outline"
              size="sm"
              data-testid="device-auth-email-first"
              onClick={() => setCursor(undefined)}
            >
              {t('workbench.device_auth_first')}
            </Button>
          )}
          {data?.hasMore && data.nextCursor && (
            <Button
              variant="outline"
              size="sm"
              data-testid="device-auth-email-next"
              onClick={() => setCursor(data.nextCursor)}
            >
              {t('workbench.device_auth_next')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            data-testid="device-auth-email-refresh"
            onClick={() => void mailboxes.reload()}
          >
            {t('common.refresh')}
          </Button>
        </div>
      )}
      <p className="text-text-secondary">
        {t('workbench.device_auth_email_help', { device: deviceName })}
      </p>
    </div>
  )
}

function ConnectionDetail({ model, ...props }: Props & { model: Model }) {
  const { t } = useTranslation('common')
  const { provider, loading, accountLoading, detailResolved, error } = model.getSnapshot()
  const disabled = loading || accountLoading || Boolean(error)
  const checkAccount = () => {
    invalidateDeviceCatalog(props.api, props.deviceId)
    return model.reload()
  }
  if (!provider || !detailResolved) {
    if (loading || error) return null
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
        <p role="status">{t('standIn.workspace.connection_unavailable')}</p>
        <Button
          variant="outline"
          size="sm"
          data-testid="device-auth-retry-provider"
          onClick={() => void model.reload()}
        >
          {t('workbench.retry')}
        </Button>
      </div>
    )
  }
  const status = provider.availability.status
  if (isConnectionProviderBlocked(provider)) {
    return (
      <ConnectionProviderStatus
        local={props.deviceId === props.localDeviceId}
        provider={provider}
        model={model}
        disabled={disabled}
        deviceName={props.deviceName}
      />
    )
  }
  if (provider.id.startsWith(GIT_CONNECTION_PREFIX)) {
    return <StandInGitConnections {...props} provider={provider} disabled={disabled} />
  }
  if (provider.id === EMAIL_PROVIDER) return <Mailboxes {...props} />
  if (status === 'auth_required') {
    return (
      <StandInSourceConnections
        {...props}
        provider={provider}
        disabled={disabled}
        onReady={checkAccount}
      />
    )
  }
  if (status === 'unchecked' && disabled) return null
  const account = [provider.availability.accountName, provider.availability.organizationName]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <p role="status" className="min-w-0 break-words">
        {status === 'ready'
          ? account || t('workbench.device_auth_available')
          : t('standIn.workspace.connection_unavailable')}
      </p>
      <Button
        variant="outline"
        size="sm"
        data-testid="device-auth-recheck"
        disabled={disabled}
        onClick={() => void checkAccount()}
      >
        {t('workbench.plugins_auth_check_again')}
      </Button>
    </div>
  )
}

export function DeviceConnections(props: Props) {
  const { t, i18n } = useTranslation('common')
  const { api, deviceId } = props
  const input = useMemo(
    () => ({
      api,
      deviceId,
      locale: i18n.language,
      unavailableTitle: t('standIn.workspace.connection_unavailable'),
    }),
    [api, deviceId, i18n.language, t]
  )
  // Account marketplace entries cannot prove a provider is installed on this device.
  const model = useMemo(
    () => createConnectionSettingsModel(input, false, { catalogSources: ['device'], inline: true }),
    [input]
  )
  const subscribe = useCallback(
    (listener: () => void) => model.subscribe(listener, input),
    [model, input]
  )
  const { providers, directoryLoaded, view, loading, accountLoading, error } = useSyncExternalStore(
    subscribe,
    model.getSnapshot
  )
  const summary = (item: ConnectionProviderDescriptor) => {
    const status = model.checkedStatus(item.id) ?? item.availability.status
    if (status === 'unchecked') return t('workbench.device_auth_unchecked')
    if (status === 'ready') return t('workbench.device_auth_available')
    if (status === 'auth_required') return t('standIn.workspace.connection_needs_auth')
    return t('standIn.workspace.connection_status_' + status, {
      defaultValue: t('standIn.workspace.connection_unavailable'),
    })
  }
  const busy = loading || accountLoading
  const refresh = error ? t('workbench.retry') : t('common.refresh')
  const failure = error && (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive"
      data-testid="device-auth-load-error"
    >
      <p className="min-w-0 break-words">{error}</p>
      <Button
        variant="outline"
        size="sm"
        data-testid="device-auth-retry"
        disabled={busy}
        onClick={() => void model.reload()}
      >
        {refresh}
      </Button>
    </div>
  )
  return (
    <section className="space-y-2">
      {!view && error ? (
        failure
      ) : (
        <div className="flex min-h-8 items-center justify-between gap-2 text-sm text-text-secondary">
          <p role="status">
            {!view && busy
              ? t('standIn.workspace.loading_connections')
              : t('workbench.device_auth_help')}
          </p>
          {!view && (
            <IconButton
              density="compact"
              tooltip={refresh}
              aria-label={refresh}
              data-testid="device-auth-refresh"
              pending={busy}
              onClick={() => void model.reload()}
            >
              <RefreshCw className="size-4" aria-hidden />
            </IconButton>
          )}
        </div>
      )}
      {directoryLoaded && (
        <InventoryList
          data={providers}
          testId="device-auth-catalog"
          onPageChange={() => model.setView(null)}
          empty={
            !busy &&
            !error && (
              <p className="py-3 text-sm text-text-secondary">{t('workbench.device_auth_empty')}</p>
            )
          }
          render={item => {
            const open = view === item.id
            return (
              <CollapsibleRoot
                key={item.id}
                open={open}
                onOpenChange={next => model.setView(next ? item.id : null)}
              >
                <CollapsibleTrigger
                  className="flex-wrap gap-y-1 py-3 text-base hover:bg-muted"
                  data-testid={`device-auth-provider-${item.id}`}
                >
                  <span className="min-w-0 flex-1 break-words font-medium">{item.displayName}</span>
                  {!open && <span className="text-sm text-text-secondary">{summary(item)}</span>}
                </CollapsibleTrigger>
                <CollapsiblePanel className="space-y-2 pb-3 pl-6">
                  {open && (
                    <>
                      {busy && (
                        <p role="status" className="text-sm text-text-secondary">
                          {t('standIn.workspace.connection_checking_account')}
                        </p>
                      )}
                      {failure}
                      <ConnectionDetail {...props} model={model} />
                    </>
                  )}
                </CollapsiblePanel>
              </CollapsibleRoot>
            )
          }}
        />
      )}
    </section>
  )
}
