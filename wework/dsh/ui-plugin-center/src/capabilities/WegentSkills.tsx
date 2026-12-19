import { TextField } from '@wegent/collaboration/controls'
import { useContext, useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { RefreshCw, Search } from 'lucide-react'
import { createHttpClient } from '@/api/http'
import {
  createWegentSkillSource,
  type SkillSourceView,
  type WegentSkillSource,
  type SkillCatalogEntry,
} from '@/api/wegentSkillSource'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { SkillInstallDialog } from './SkillInstallDialog'
import { installation } from './skillOrigin'

interface CatalogProps {
  installedPaths: ReadonlySet<string>
  localReady: boolean
  projectPath: string
  onInstalled: (warning?: boolean) => void
}

export function WegentSkills(props: CatalogProps) {
  const cloud = useContext(CloudConnectionContext)
  const { t } = useTranslation('capabilities')
  const api = cloud?.apiBaseUrl
  const userId = cloud?.user?.id
  const getToken = cloud?.getTokenForAccount
  const token = cloud?.token
  const source = useMemo(() => {
    if (!api || !userId || !token) return null
    const client = createHttpClient({
      baseUrl: api,
      getToken: () => (getToken ? getToken(api, userId) : token),
      redirectOnUnauthorized: false,
    })
    return createWegentSkillSource(client, JSON.stringify([api, userId]))
  }, [api, userId, getToken, token])
  if (!source || !cloud?.isConnected)
    return (
      <p className="py-8 text-text-secondary" data-testid="skills-wegent-login">
        {t('signIn')}
      </p>
    )
  return <Catalog key={source.account} {...props} source={source} />
}

function Catalog({
  source,
  installedPaths,
  localReady,
  projectPath,
  onInstalled,
}: CatalogProps & { source: WegentSkillSource }) {
  const { t } = useTranslation('capabilities')
  const [view, setView] = useState<SkillSourceView>('available')
  const [query, setQuery] = useState('')
  const [keyword, setKeyword] = useState('')
  const [history, setHistory] = useState([''])
  const [selected, setSelected] = useState<SkillCatalogEntry | null>(null)
  const cursor = history[history.length - 1]
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify([source.account, view, cursor, keyword]), signal =>
        source.list(view, cursor, keyword, signal)
      ),
    [source, view, cursor, keyword]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const busy = snapshot.status === 'loading' || snapshot.status === 'idle'
  const search = query.trim().toLocaleLowerCase()
  const rows = useMemo(
    () =>
      snapshot.data?.items.map(item => {
        const selection = { source, item, installedPaths }
        const previous =
          installation(selection) || (projectPath && installation(selection, projectPath))
        const text = [item.name, item.displayName, item.description, item.author, item.namespace]
          .join(' ')
          .toLocaleLowerCase()
        return { item, previous, text }
      }),
    [source, snapshot.data, installedPaths, projectPath]
  )
  const items = view === 'market' || !search ? rows : rows?.filter(row => row.text.includes(search))
  const next = snapshot.data?.next
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {(['available', 'market'] as const).map(value => (
          <Button
            key={value}
            size="sm"
            variant={view === value ? 'secondary' : 'ghost'}
            data-testid={`wegent-source-${value}`}
            aria-pressed={view === value}
            onClick={() => {
              setView(value)
              setHistory([''])
              setQuery('')
              setKeyword('')
            }}
          >
            {t(value)}
          </Button>
        ))}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          disabled={busy}
          data-testid="wegent-refresh"
          aria-label={t('refresh')}
          onClick={() => void resource.reload()}
        >
          <RefreshCw />
        </Button>
      </div>
      <form
        className="my-3 flex gap-2"
        onSubmit={event => {
          event.preventDefault()
          if (view === 'market') {
            setHistory([''])
            setKeyword(query.trim())
          }
        }}
      >
        <TextField
          type="search"
          data-testid="wegent-search"
          className="w-full"
          placeholder={t(view === 'market' ? 'searchMarket' : 'searchPage')}
          aria-label={t(view === 'market' ? 'searchMarket' : 'searchPage')}
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        {view === 'market' && (
          <Button type="submit" data-testid="wegent-search-submit" size="sm" variant="outline">
            <Search />
            {t('search')}
          </Button>
        )}
      </form>
      <p className="mb-3 text-sm text-text-secondary">{t('sourceHint')}</p>
      {snapshot.status === 'error' && <p role="alert">{t('cloudFailed')}</p>}
      {busy && <p role="status">{t('loading')}</p>}
      <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto" aria-busy={busy}>
        {snapshot.status === 'ready' && !items?.length && (
          <p className="py-8 text-center text-text-secondary">{t('noSearchResults')}</p>
        )}
        {items?.map(({ item, previous }) => {
          const changed =
            previous &&
            (previous.version !== item.version ||
              Boolean(
                previous.updatedAt && item.updated_at && previous.updatedAt !== item.updated_at
              ))
          return (
            <article
              key={item.id}
              data-testid={`wegent-skill-${item.id}`}
              className="flex items-start gap-3 py-4"
            >
              <div className="min-w-0 flex-1 break-words">
                <h3 className="font-medium">{item.displayName || item.name}</h3>
                <p className="mt-1 text-sm text-text-secondary">{item.description}</p>
                <p className="mt-1 text-xs text-text-muted">
                  {[
                    t(item.origin),
                    item.namespace !== 'default' && item.namespace,
                    item.author,
                    item.version,
                    item.bindShells?.join(', '),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                {previous && (
                  <p className="text-sm text-text-secondary">
                    {t(changed ? 'updateAvailable' : 'alreadyInstalled')}
                  </p>
                )}
              </div>
              <Button
                size="sm"
                variant="outline"
                data-testid={`wegent-install-${item.id}`}
                disabled={!localReady || snapshot.status !== 'ready'}
                onClick={() => setSelected(item)}
              >
                {t(previous ? 'checkUpdate' : 'preview')}
              </Button>
            </article>
          )
        })}
      </div>
      {(history.length > 1 || next) && (
        <div className="mt-3 flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={history.length === 1 || busy}
            data-testid="wegent-previous"
            onClick={() => setHistory(h => h.slice(0, -1))}
          >
            {t('previous')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!next || busy}
            data-testid="wegent-next"
            onClick={() => next && setHistory(h => [...h, next])}
          >
            {t('next')}
          </Button>
        </div>
      )}
      {selected && (
        <SkillInstallDialog
          kind="wegent"
          wegent={{ source, item: selected, installedPaths }}
          projectPath={projectPath}
          onClose={() => setSelected(null)}
          onInstalled={onInstalled}
        />
      )}
    </>
  )
}
