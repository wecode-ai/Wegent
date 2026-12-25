import { Checkbox, TextField } from '@wegent/collaboration/controls'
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
import {
  checkKey,
  hiddenByDefault,
  installationName,
  localCompatibility,
  needsSetup,
  type PreviewCheck,
} from './skillCompatibility'
import { installation, nameConflict } from './skillOrigin'

interface CatalogProps {
  home: string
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
  const role = cloud?.user?.role
  const getToken = cloud?.getTokenForAccount
  const token = cloud?.token
  const source = useMemo(() => {
    if (!api || !userId || !token) return null
    const client = createHttpClient({
      baseUrl: api,
      getToken: () => (getToken ? getToken(api, userId) : token),
      redirectOnUnauthorized: false,
    })
    return createWegentSkillSource(client, JSON.stringify([api, userId]), { id: userId, role })
  }, [api, userId, role, getToken, token])
  if (!source || !cloud?.isConnected)
    return (
      <p className="py-8 text-text-secondary" data-testid="skills-wegent-login">
        {t('signIn')}
      </p>
    )
  return <Catalog key={JSON.stringify([source.account, role])} {...props} source={source} />
}

function Catalog({
  source,
  home,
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
  const [hideSetup, setHideSetup] = useState(false)
  const [hideUnavailable, setHideUnavailable] = useState(true)
  const [checks, setChecks] = useState(() => new Map<string, PreviewCheck>())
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
        const selection = { source, item, installedPaths, home }
        const personal = installation(selection)
        const project = projectPath ? installation(selection, projectPath) : undefined
        const text = [item.name, item.displayName, item.description, item.author, item.namespace]
          .join(' ')
          .toLocaleLowerCase()
        return { item, selection, personal, project, text, key: checkKey(item) }
      }),
    [source, snapshot.data, installedPaths, projectPath, home]
  )
  const assessed = useMemo(
    () =>
      rows?.map(({ item, selection, personal, project, text, key }) => {
        const previous = personal ?? project
        const check = checks.get(key)
        const installed =
          previous && previous.version === item.version && previous.updatedAt === item.updated_at
            ? previous.requirements
            : undefined
        const local = localCompatibility(
          item,
          check?.status === 'downloaded' ? check.requirements : installed
        )
        const name = check?.status === 'downloaded' ? check.name : installationName(item)
        const conflict =
          nameConflict(selection, name, personal) ||
          (projectPath && nameConflict(selection, name, project, projectPath))
        return {
          item,
          previous,
          text,
          local,
          name,
          conflict,
          access: check?.status ?? item.downloadHint,
        } as const
      }),
    [rows, checks, projectPath]
  )
  const matching =
    view === 'market' || !search ? assessed : assessed?.filter(row => row.text.includes(search))
  const items = matching?.filter(
    row =>
      !(hideUnavailable && hiddenByDefault(row.access, row.local)) &&
      !(hideSetup && needsSetup(row.local))
  )
  const hidden = (matching?.length ?? 0) - (items?.length ?? 0)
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
          onClick={() => {
            setChecks(new Map())
            void resource.reload()
          }}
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
      <div className="mb-3 flex flex-wrap items-center gap-3 text-sm text-text-secondary">
        <p>{t('sourceHint')}</p>
        <label className="flex min-h-11 items-center gap-2 md:min-h-0">
          <Checkbox
            data-testid="wegent-hide-unavailable"
            checked={hideUnavailable}
            onCheckedChange={checked => setHideUnavailable(checked === true)}
          />
          {t('hideUnavailable')}
        </label>
        <label className="flex min-h-11 items-center gap-2 md:min-h-0">
          <Checkbox
            data-testid="wegent-hide-setup"
            checked={hideSetup}
            onCheckedChange={checked => setHideSetup(checked === true)}
          />
          {t('hideSetup')}
        </label>
        {hidden > 0 && <span role="status">{t('hiddenCount', { count: hidden })}</span>}
      </div>
      {snapshot.status === 'error' && <p role="alert">{t('cloudFailed')}</p>}
      {busy && <p role="status">{t('loading')}</p>}
      <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto" aria-busy={busy}>
        {snapshot.status === 'ready' && !items?.length && (
          <p className="py-8 text-center text-text-secondary">
            {t(hidden ? 'pageHidden' : 'noSearchResults')}
          </p>
        )}
        {items?.map(({ item, previous, local, access, conflict, name }) => {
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
                <p
                  className="mt-1 text-sm text-text-secondary"
                  data-testid={`wegent-compatibility-${item.id}`}
                >
                  {t(access)} · {t(local)}
                </p>
                {conflict && (
                  <p data-testid={`wegent-conflict-${item.id}`} className="text-sm">
                    {t('nameConflict', { name })}
                  </p>
                )}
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
          wegent={{ source, item: selected, installedPaths, home }}
          projectPath={projectPath}
          onChecked={check =>
            setChecks(current => {
              const next = new Map(current)
              next.set(checkKey(selected), check)
              const oldest = next.keys().next().value
              if (next.size > 100 && oldest) next.delete(oldest)
              return next
            })
          }
          onClose={() => setSelected(null)}
          onInstalled={onInstalled}
        />
      )}
    </>
  )
}
