import {
  ASSISTANT_CONNECTOR_PAGE_SIZE as PAGE_SIZE,
  type AssistantConnector,
  type AssistantConnectorClient,
  type AssistantConnectorOffer,
} from '@/api/cloud/assistantConnectors'
import { ApiError } from '@/api/http'
import { useTranslation } from '@/hooks/useTranslation'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Bell, Loader2, Search } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { connectorToolLabel } from './standInConnectionSettingsModel'

interface DirectoryProps {
  client: AssistantConnectorClient
  disabled: boolean
  installed?: ReadonlyMap<string, AssistantConnector>
  onInstall(offer: AssistantConnectorOffer, tools: string[]): Promise<void>
  onManage(piece: string): void
  onChanged(): void
}

export function AssistantConnectorDirectory({
  client,
  disabled,
  installed,
  onInstall,
  onManage,
  onChanged,
}: DirectoryProps) {
  const { t } = useTranslation('common')
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [pending, setPending] = useState<string>()
  const installing = useRef(false)
  const search = query.trim()
  const source = useMemo(
    () =>
      createAsyncResource(
        JSON.stringify([search, offset]),
        signal => client.search(search, offset, signal),
        { delayMs: search ? 220 : 0 }
      ),
    [client, search, offset]
  )
  const result = useSyncExternalStore(source.subscribe, source.getSnapshot)
  const [changed, setChanged] = useState<typeof source>()
  const { data } = result
  const install = async (offer: AssistantConnectorOffer, tools: string[]) => {
    if (
      installing.current ||
      disabled ||
      !offer.available ||
      !tools.length ||
      !source.hasSubscribers()
    )
      return
    installing.current = true
    setChanged(undefined)
    setPending(offer.piece)
    try {
      await onInstall(offer, tools)
    } catch (error) {
      if (error instanceof ApiError && [404, 409].includes(error.status)) {
        setChanged(source)
        onChanged()
        void source.reload()
        return
      }
      return t('standIn.market.installFailed')
    } finally {
      installing.current = false
      setPending(undefined)
    }
  }
  return (
    <section className="space-y-2">
      <label className="flex min-h-11 items-center gap-2 rounded-xl bg-muted px-3 text-text-secondary">
        <Search aria-hidden="true" className="size-4 shrink-0" />
        <TextField
          type="search"
          appearance="plain"
          maxLength={100}
          data-testid="assistant-market-search"
          aria-label={t('standIn.market.search')}
          placeholder={t('standIn.market.search')}
          className="min-w-0 flex-1 appearance-none text-base text-text-primary placeholder:text-text-secondary"
          value={query}
          disabled={!!pending}
          onChange={event => {
            setQuery(event.target.value)
            setOffset(0)
          }}
        />
      </label>
      {changed === source && (
        <p
          role="alert"
          className="text-sm text-text-secondary"
          data-testid="assistant-market-changed"
        >
          {t('standIn.market.changed')}
        </p>
      )}
      {result.status === 'error' && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-destructive" role="alert">
          {t('standIn.market.searchFailed')}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="text-text-primary"
            data-testid="assistant-market-search-retry"
            onClick={() => void source.reload()}
          >
            {t('standIn.workspace.connection_retry')}
          </Button>
        </div>
      )}
      {result.status === 'loading' && (
        <p role="status" className="text-sm">
          {t('common.loading')}
        </p>
      )}
      {data && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span
              role="status"
              className="text-sm text-text-secondary"
              data-testid="assistant-market-total"
            >
              {data.items.length
                ? t('standIn.market.results', {
                    start: offset + 1,
                    end: offset + data.items.length,
                    total: data.total,
                  })
                : t('standIn.market.noResults')}
            </span>
            {(offset > 0 || data.total > PAGE_SIZE) && (
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="assistant-market-prev"
                  disabled={!!pending || !offset}
                  onClick={() => setOffset(offset - PAGE_SIZE)}
                >
                  {t('standIn.market.previous')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="assistant-market-next"
                  disabled={!!pending || offset + PAGE_SIZE >= data.total}
                  onClick={() => setOffset(offset + PAGE_SIZE)}
                >
                  {t('standIn.market.next')}
                </Button>
              </div>
            )}
          </div>
          <ul className="divide-y divide-border">
            {data.items.map(offer => (
              <Offer
                key={JSON.stringify([offer.piece, offer.version, offer.revision])}
                offer={offer}
                installed={installed?.has(offer.piece) ?? false}
                onManage={() => onManage(offer.piece)}
                disabled={disabled || !!pending || result.status !== 'ready'}
                pending={pending === offer.piece}
                onInstall={tools => install(offer, tools)}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

function Offer({
  offer,
  installed,
  disabled,
  pending,
  onManage,
  onInstall,
}: {
  offer: AssistantConnectorOffer
  installed: boolean
  disabled: boolean
  pending: boolean
  onManage(): void
  onInstall(tools: string[]): Promise<string | undefined>
}) {
  const { t } = useTranslation('common')
  const [expanded, setExpanded] = useState(false)
  const [selected, setSelected] = useState(() => new Set<string>())
  const [error, setError] = useState<string>()
  const { piece, tools, available } = offer
  const supported = available && !!offer.revision && tools.length > 0
  return (
    <li
      className="space-y-2 py-3"
      aria-disabled={!supported}
      data-testid={`assistant-market-offer-${piece}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-40 break-words">
          <h4 className={supported ? 'text-base font-medium' : 'text-base text-text-secondary'}>
            {offer.name}
          </h4>
          <span className="text-xs text-text-secondary">
            {supported
              ? t(
                  offer.auth_type === 'none' ? 'standIn.market.noAuth' : 'standIn.market.personal',
                  {
                    total: tools.length,
                  }
                )
              : t('standIn.market.unsupported')}
          </span>
        </div>
        {supported &&
          (installed ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled}
              data-testid={`assistant-market-manage-${piece}`}
              onClick={onManage}
            >
              {t('standIn.market.manage')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              aria-expanded={expanded}
              data-testid={`assistant-market-choose-${piece}`}
              onClick={() => setExpanded(!expanded)}
            >
              {t(expanded ? 'standIn.market.collapse' : 'standIn.market.choose')}
            </Button>
          ))}
      </div>
      {offer.description && (
        <p className="break-words text-sm text-text-secondary">{offer.description}</p>
      )}
      {expanded && !installed && supported && (
        <fieldset className="min-w-0 space-y-2" disabled={disabled}>
          <legend className="text-sm font-medium">
            {t('standIn.market.chooseHint', { version: offer.version })}
          </legend>
          {tools.map(tool => (
            <label key={tool.name} className="flex items-start gap-2 break-words text-sm">
              <Checkbox
                data-testid={`assistant-market-tool-${piece}-${tool.name}`}
                checked={selected.has(tool.name)}
                disabled={disabled}
                onCheckedChange={checked =>
                  setSelected(current => {
                    const next = new Set(current)
                    if (checked === true) next.add(tool.name)
                    else next.delete(tool.name)
                    return next
                  })
                }
              />
              <span className="min-w-0 pt-2 md:pt-0.5">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0">{connectorToolLabel(t, tool.name, tool.title)}</span>
                  <span
                    className="inline-flex items-center gap-1 text-xs text-text-secondary"
                    data-testid={`assistant-market-watch-${piece}-${tool.name}`}
                  >
                    {tool.watch && <Bell aria-hidden="true" className="size-3 shrink-0" />}
                    {t(`standIn.market.watch.${tool.watch ?? 'none'}`)}
                  </span>
                </span>
                {tool.description && (
                  <span className="block text-text-secondary">{tool.description}</span>
                )}
              </span>
            </label>
          ))}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button
            type="button"
            size="sm"
            disabled={!selected.size || disabled}
            aria-busy={pending}
            data-testid={`assistant-market-install-${piece}`}
            onClick={async () => {
              setError(undefined)
              setError(await onInstall(Array.from(selected)))
            }}
          >
            {pending && (
              <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            )}
            {t(pending ? 'standIn.market.installing' : 'standIn.market.install')}
          </Button>
        </fieldset>
      )}
    </li>
  )
}
