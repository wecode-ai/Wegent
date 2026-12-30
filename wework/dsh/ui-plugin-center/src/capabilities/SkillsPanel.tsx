import { TextField, SegmentedControl, Checkbox } from '@wegent/collaboration/controls'
import { ActionMenu } from '@/components/common/ActionMenu'
import { SkillIcon, SkillCard, SkillDetails, type SkillCommand } from './SkillCards'
import { SkillEditor, SkillShare } from './SkillEditor'
import {
  localIndex,
  useSkillCloud,
  useSkillMarket,
  type MarketRow,
  type SkillCloud,
} from './skillMarket'
import { needsSetup } from './skillCompatibility'
import type { PluginAccessResponse } from '@/types/api'
import { verifyShare } from '@/api/skillSharing'
import {
  readSkillDocument,
  previewDraft,
  installSkills,
  discardSkillPreview,
  type SkillDocument,
} from '@/api/local/capabilities'
import { SkillPager, PAGE_SIZE } from './SkillPager'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useRef, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import {
  FilePlus2,
  GitBranch,
  Plus,
  Monitor,
  SlidersHorizontal,
  FolderOpen,
  RefreshCw,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { openNativeDirectoryPicker } from '@/lib/native-directory-picker'
import {
  listStandaloneSkills,
  setSkillEnabled,
  removeSkill,
  readCapabilityHome,
  type StandaloneSkill,
} from '@/api/local/capabilities'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { queueStandaloneSkillTrial } from '@/features/plugins/pluginTrial'
import { navigateTo } from '@/lib/navigation'
import { forgetInstallation, originOf, rememberOrigin, type SkillOrigin } from './skillOrigin'

import { sources, useSkillMarketNavigation, type MarketLocation } from './skillMarketNavigation'
import { SkillInstallDialog } from './SkillInstallDialog'

const EMPTY_SKILLS: StandaloneSkill[] = []

function createSkillInventoryResource(projectPath: string) {
  let loaded = false
  return createAsyncResource(JSON.stringify(['standalone-skills', projectPath]), () => {
    const forceReload = loaded
    loaded = true
    return listStandaloneSkills(projectPath || undefined, forceReload).then(value => ({
      ...value,
      publications: new Map<string, SkillOrigin>(),
    }))
  })
}

export function SkillsPanel({ returning }: { returning?: boolean }) {
  const navigation = useSkillMarketNavigation()
  const cloud = useSkillCloud()
  return (
    <SkillMarket
      key={cloud?.account ?? 'local'}
      cloud={cloud}
      previous={returning ? navigation.previous : undefined}
      manage={navigation.manage}
    />
  )
}
type Selection = {
  row: MarketRow
  mode: 'details' | 'config' | 'install' | 'copy' | 'edit' | 'share'
  document?: SkillDocument
  access?: PluginAccessResponse
}
function SkillMarket({
  cloud,
  previous,
  manage,
}: {
  cloud: SkillCloud | null
  previous?: MarketLocation
  manage(location: MarketLocation): void
}) {
  const { t } = useTranslation('capabilities')
  const [projectPath, setProjectPath] = useState(previous?.projectPath ?? '')
  const [filter, setFilter] = useState<(typeof sources)[number]>(previous?.filter ?? 'all')
  const [query, setQuery] = useState(previous?.query ?? '')
  const [pending, setPending] = useState('')
  const [actionError, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [kind, setKind] = useState<'git' | 'local' | 'draft' | null>(null)
  const [selection, select] = useState<Selection | null>(null)
  const [hideSetup, setHideSetup] = useState(previous?.hideSetup ?? false)
  const [removing, setRemoving] = useState<StandaloneSkill | null>(null)
  const skillResource = useMemo(() => createSkillInventoryResource(projectPath), [projectPath])
  const [homeResource] = useState(() => createAsyncResource('capability-home', readCapabilityHome))
  const snapshot = useSyncExternalStore(
    skillResource.subscribe,
    skillResource.getSnapshot,
    skillResource.getSnapshot
  )
  const homeSnapshot = useSyncExternalStore(
    homeResource.subscribe,
    homeResource.getSnapshot,
    homeResource.getSnapshot
  )
  const skills = snapshot.data?.skills ?? EMPTY_SKILLS
  const home = homeSnapshot.data ?? ''
  const scroll = useRef<HTMLDivElement>(null)
  const inventory = useMemo(
    () => localIndex(skills, home, projectPath),
    [skills, home, projectPath]
  )
  const market = useSkillMarket(
    cloud,
    inventory,
    home,
    projectPath,
    snapshot.data?.publications,
    previous
  )
  const loading = !snapshot.settled && snapshot.status !== 'error'
  const error =
    actionError ||
    (snapshot.status === 'error' || homeSnapshot.status === 'error'
      ? t('loadFailed')
      : snapshot.data?.errors.length
        ? t('skillDiscoveryErrors', { count: snapshot.data.errors.length })
        : '')
  const refresh = useCallback(async () => {
    await Promise.all([skillResource.reload(), homeResource.reload()])
  }, [skillResource, homeResource])
  const [page, setPage] = useState(previous?.page ?? 0)
  async function toggle(skill: StandaloneSkill) {
    setPending(skill.path)
    setError('')
    try {
      await setSkillEnabled(skill.path, !skill.enabled)
      await refresh()
    } catch {
      setError(t('updateFailed'))
    } finally {
      setPending('')
    }
  }
  async function uninstall() {
    if (!removing) return
    setError('')
    setPending(removing.path)
    try {
      await removeSkill(removing.path, removing.scope === 'repo' ? projectPath : undefined)
      forgetInstallation(removing.path)
      setRemoving(null)
      await refresh()
      setNotice(t('removed'))
    } catch {
      setError(t('removeFailed'))
      setRemoving(null)
    } finally {
      setPending('')
    }
  }
  function runSkill(skill: StandaloneSkill) {
    const deviceId = getKnownLocalExecutorDeviceId()
    try {
      queueStandaloneSkillTrial(
        skill,
        skill.scope === 'repo' && projectPath && deviceId
          ? { deviceId, path: projectPath }
          : undefined
      )
      navigateTo('/')
    } catch {
      setError(t('useFailed'))
    }
  }
  const [marketQuery, setMarketQuery] = useState(previous?.marketQuery ?? '')
  const openManagement = () =>
    manage({
      projectPath,
      filter,
      query,
      hideSetup,
      page,
      view: market.view,
      history: market.history,
      keyword: market.keyword,
      marketQuery,
    })
  const index = useMemo(
    () =>
      market.items.map(row => ({
        row,
        text: [row.title, row.description, row.skill?.name, row.author].join(' ').toLowerCase(),
      })),
    [market.items]
  )
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    return index.filter(
      ({ row, text }) =>
        (filter === 'all' || row.kind === filter) &&
        !(hideSetup && row.compatibility && needsSetup(row.compatibility)) &&
        (!term || text.includes(term))
    )
  }, [index, filter, query, hideSetup])
  const installed = useMemo(() => market.items.filter(row => row.skill), [market.items])
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1))
  const busy = Boolean(pending)
  const ready = snapshot.status === 'ready'
  const browsing = filter === 'wegent' && market.view === 'market'
  const remoteBusy = market.page.status === 'loading' || market.shares.status === 'loading'
  const close = () => select(null)
  function done(message: string) {
    close()
    setKind(null)
    setNotice(message)
    setError('')
    setPage(0)
    if (selection?.mode === 'share') {
      const { key } = selection.row
      const origin = originOf(key)
      skillResource.update(
        value => value && { ...value, publications: new Map(value.publications).set(key, origin) }
      )
      void market.shared.reload()
      return
    }
    if (kind || selection?.mode === 'copy') {
      setFilter('all')
      setQuery('')
      market.change('available')
    }
    void refresh()
  }
  async function prepare(row: MarketRow, mode: 'share' | 'copy' | 'edit') {
    if (!row.skill || !row.managed) return
    setPending(row.key)
    try {
      const document = await readSkillDocument(
        row.skill.path,
        row.skill.scope === 'repo' ? projectPath : undefined
      )
      if (mode !== 'share') {
        select({ row, mode, document })
        return
      }
      if (!cloud) {
        setError(t('signIn'))
        return
      }
      const publication = row.origin?.publication
      if (publication?.account === cloud.account && !row.share?.owner)
        throw new Error('Missing publication')
      const access: PluginAccessResponse = row.share?.owner
        ? await cloud.api.getMarketplacePluginAccess(row.share.id)
        : {
            scope: 'private',
            accessRevision: '',
            pluginId: 0,
            targets: [],
            allowCopy: false,
            revocationPendingCount: 0,
          }
      select({ row, mode, document, access })
    } catch {
      close()
      setError(t(mode === 'share' ? 'shareFailed' : 'readFailed'))
    } finally {
      setPending('')
    }
  }
  async function installShare(row: MarketRow) {
    if (!cloud || !row.share) return
    setPending(row.key)
    try {
      const share = await verifyShare(cloud.api, row.share)
      const { name, description, body } = share.snapshot
      const preview = await previewDraft(name, description, body)
      try {
        cloud.requireCurrent()
        const result = await installSkills(preview.token, [preview.skills[0].path])
        const path = result.installed[0] + '/SKILL.md'
        forgetInstallation(path)
        try {
          rememberOrigin(
            path,
            share.owner
              ? {
                  kind: 'created',
                  title: share.title,
                  version: share.version,
                  publication: {
                    id: share.id,
                    account: cloud.account,
                    version: share.version,
                    restricted: share.restricted,
                  },
                }
              : {
                  kind: 'shared',
                  account: cloud.account,
                  id: share.id,
                  title: share.title,
                  version: share.version,
                }
          )
        } catch {
          done(t('receiptFailed'))
          return
        }
      } catch (e) {
        await discardSkillPreview(preview.token)
        throw e
      }
      done(t('installed'))
    } catch {
      close()
      setError(t('sharedInstallFailed'))
    } finally {
      setPending('')
    }
  }
  const act: SkillCommand = (action, row) => {
    if (busy) return
    setError('')
    setNotice('')
    if (action === 'install' && !ready) {
      setError(t('loadFailed'))
      return
    }
    if (action === 'details' || action === 'config') {
      select({ row, mode: action })
      return
    }
    if (action === 'install') {
      if (row.remote) select({ row, mode: 'install' })
      else if (selection?.row.key === row.key) void installShare(row)
      else select({ row, mode: 'details' })
      return
    }
    if (!row.skill) return
    if (
      action === 'use' &&
      row.compatibility &&
      needsSetup(row.compatibility) &&
      selection?.row.key !== row.key
    ) {
      select({ row, mode: 'config' })
      return
    }
    close()
    if (action === 'toggle') {
      void toggle(row.skill)
      return
    }
    if (action === 'remove') {
      setRemoving(row.skill)
      return
    }
    if (action === 'use') {
      if (row.skill.enabled) runSkill(row.skill)
      return
    }
    void prepare(row, action)
  }
  const remote = selection?.row.remote
  const next = market.page.data?.next
  const removingRow = removing && inventory.rows.get(removing.path.replaceAll('\\', '/'))
  const deleting = removingRow?.kind === 'created'
  return (
    <section
      data-testid="skills-panel"
      className="mx-auto flex h-full min-h-0 w-full max-w-[1120px] flex-col overflow-y-auto px-5 py-5 md:px-10"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="heading-base shrink-0 text-text-primary">{t('market')}</h1>
            <Button
              size="sm"
              variant="ghost"
              data-testid="skills-project"
              disabled={busy}
              title={projectPath || t('selectProject')}
              onClick={async () => {
                try {
                  const path = await openNativeDirectoryPicker(projectPath || undefined)
                  if (path && path !== projectPath) {
                    setProjectPath(path)
                    setPage(0)
                    setError('')
                    setNotice('')
                  }
                } catch {
                  setError(t('pickerFailed'))
                }
              }}
            >
              {projectPath ? <FolderOpen /> : <Monitor />}
              <span className="max-w-36 truncate">
                {projectPath ? projectPath.split(/[\\/]/).at(-1) : t('device')}
              </span>
            </Button>
          </div>
          <p className="mt-1 text-sm text-text-secondary">{t('skillsDescription')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={loading || busy || remoteBusy}
            data-testid="skills-refresh"
            aria-label={t('refresh')}
            onClick={() => {
              setNotice('')
              setError('')
              void refresh()
              void market.reload()
            }}
          >
            <RefreshCw className={loading || remoteBusy ? 'animate-spin' : ''} />
          </Button>
          <ActionMenu
            testId="skills-create-menu"
            placement="bottom-end"
            icon={Plus}
            ariaLabel={t('createMenu')}
            triggerLabel={t('createMenu')}
            disabled={busy}
            items={[
              {
                icon: FilePlus2,
                label: t('create'),
                testId: 'skills-create',
                onSelect: () => setKind('draft'),
              },
              {
                icon: FolderOpen,
                label: t('importLocal'),
                testId: 'skills-import',
                onSelect: () => setKind('local'),
              },
              {
                icon: GitBranch,
                label: t('installGit'),
                testId: 'skills-install-git',
                onSelect: () => setKind('git'),
              },
            ]}
          />
          <Button
            size="sm"
            variant="outline"
            data-testid="skills-manage"
            disabled={busy}
            onClick={openManagement}
          >
            <SlidersHorizontal />
            {t('manage')}
          </Button>
        </div>
      </header>
      {installed.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <span className="mr-1 text-sm font-medium">
            {t('installedSkills')} · {installed.length}
          </span>
          {installed.slice(0, 10).map((row, i) => (
            <Button
              key={row.key}
              variant="ghost"
              size="sm"
              className="!size-8 !p-0"
              data-testid={'skill-shortcut-' + i}
              title={row.title}
              aria-label={row.title}
              onClick={() => act('details', row)}
            >
              <SkillIcon row={row} small />
            </Button>
          ))}
          {installed.length > 10 && (
            <Button
              size="sm"
              variant="ghost"
              data-testid="skills-more-installed"
              onClick={openManagement}
            >
              +{installed.length - 10}
            </Button>
          )}
        </div>
      )}
      <div className="my-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
        <SegmentedControl
          className="md:!w-[460px] max-w-full"
          label={t('market')}
          value={filter}
          options={sources.map(value => ({
            value,
            label: t(value),
            testId: 'skills-source-' + value,
          }))}
          onChange={value => {
            setFilter(value)
            setPage(0)
            setNotice('')
            setError('')
            if (value !== 'wegent' && market.view !== 'available') market.change('available')
          }}
        />
        <form
          className="flex min-w-40 flex-1 items-center gap-2 md:max-w-72"
          onSubmit={e => {
            e.preventDefault()
            if (browsing) {
              market.change('market', marketQuery.trim())
              setPage(0)
            }
          }}
        >
          <TextField
            type="search"
            data-testid="skills-search"
            className="w-full"
            placeholder={t(browsing ? 'searchMarket' : 'searchSkills')}
            aria-label={t('searchSkills')}
            value={browsing ? marketQuery : query}
            onChange={e => {
              setPage(0)
              if (browsing) setMarketQuery(e.target.value)
              else {
                if (scroll.current) scroll.current.scrollTop = 0
                setQuery(e.target.value)
              }
            }}
          />
          {browsing && (
            <Button size="sm" variant="outline" type="submit" data-testid="wegent-search-submit">
              {t('search')}
            </Button>
          )}
        </form>
      </div>
      {filter === 'wegent' && cloud && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {(['available', 'market'] as const).map(view => (
            <Button
              key={view}
              variant={view === market.view ? 'secondary' : 'ghost'}
              size="sm"
              data-testid={'wegent-source-' + view}
              onClick={() => {
                market.change(view)
                setPage(0)
                setQuery('')
                setMarketQuery('')
              }}
            >
              {t(view === 'available' ? 'available' : 'published')}
            </Button>
          ))}
          <label className="ml-auto flex items-center gap-2 text-sm text-text-secondary">
            <Checkbox
              checked={hideSetup}
              data-testid="wegent-hide-setup"
              onCheckedChange={v => setHideSetup(v === true)}
            />
            {t('hideSetup')}
          </label>
        </div>
      )}
      {error && (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-3 text-sm text-text-secondary">
          {notice}
        </p>
      )}
      {!cloud && (filter === 'wegent' || filter === 'shared') && (
        <p data-testid="skills-wegent-login">{t('signIn')}</p>
      )}
      {(market.page.status === 'error' || market.shares.status === 'error') && (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {t(market.page.status === 'error' ? 'cloudFailed' : 'sharesFailed')}
        </p>
      )}
      {loading && <p role="status">{t('loading')}</p>}
      <div
        ref={scroll}
        key={JSON.stringify([currentPage, filter, market.view, market.history.length])}
        className="min-h-36 flex-1 overflow-y-auto"
        aria-busy={loading || remoteBusy}
      >
        {!loading && !remoteBusy && !visible.length && (
          <p className="py-12 text-center text-text-secondary">
            {t(query || browsing ? 'noSearchResults' : 'noSkills')}
          </p>
        )}
        <div className="plugin-market-card-grid">
          {visible
            .slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
            .map(({ row }, index) => (
              <SkillCard
                key={row.key}
                row={row}
                index={index}
                busy={busy}
                ready={ready}
                act={act}
              />
            ))}
        </div>
      </div>
      <SkillPager id="skills" page={currentPage} count={visible.length} setPage={setPage} />
      {(filter === 'wegent' || filter === 'all') && (market.history.length > 1 || next) && (
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={remoteBusy || market.history.length === 1}
            data-testid="wegent-previous"
            onClick={() => {
              market.setHistory(a => a.slice(0, -1))
              setPage(0)
            }}
          >
            {t('previousSource')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={remoteBusy || !next}
            data-testid="wegent-next"
            onClick={() => {
              if (next) market.setHistory(a => [...a, next])
              setPage(0)
            }}
          >
            {t('nextSource')}
          </Button>
        </div>
      )}
      {selection && (selection.mode === 'details' || selection.mode === 'config') && (
        <SkillDetails
          row={selection.row}
          act={act}
          busy={busy}
          close={close}
          config={selection.mode === 'config'}
        />
      )}
      {selection &&
        selection.document &&
        (selection.mode === 'copy' || selection.mode === 'edit') && (
          <SkillEditor
            row={selection.row}
            document={selection.document}
            cloud={cloud}
            copy={selection.mode === 'copy'}
            projectPath={projectPath}
            close={close}
            done={done}
          />
        )}
      {cloud && selection?.mode === 'share' && selection.access && selection.document && (
        <SkillShare
          cloud={cloud}
          row={selection.row}
          access={selection.access}
          document={selection.document}
          close={close}
          done={done}
        />
      )}
      {(kind || (selection?.mode === 'install' && remote && cloud)) && (
        <SkillInstallDialog
          kind={kind ?? 'wegent'}
          wegent={
            remote && cloud
              ? {
                  source: cloud.source,
                  item: remote,
                  installedPaths: inventory.installedPaths,
                  home,
                }
              : undefined
          }
          projectPath={projectPath}
          onChecked={check => remote && market.checked(remote, check)}
          onClose={() => {
            setKind(null)
            close()
          }}
          onInstalled={warning => done(t(warning ? 'receiptFailed' : 'installed'))}
        />
      )}
      <ConfirmDialog
        open={Boolean(removing)}
        title={t(deleting ? 'delete' : 'uninstall')}
        description={t(deleting ? 'deleteConfirm' : 'removeSkillConfirm', {
          name: removingRow?.title,
        })}
        cancelLabel={t('cancel')}
        confirmLabel={t(deleting ? 'delete' : 'uninstall')}
        confirmTestId="skill-remove-confirm"
        destructive
        pending={busy}
        onClose={() => setRemoving(null)}
        onConfirm={() => void uninstall()}
      />
    </section>
  )
}
