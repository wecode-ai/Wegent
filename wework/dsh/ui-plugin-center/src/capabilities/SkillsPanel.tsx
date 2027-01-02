import {
  MarketplaceSearchInput,
  type MarketplaceSearchInputHandle,
} from '../MarketplaceSearchInput'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  MarketplaceHeader,
  MarketplaceToolbar,
  MarketplacePage,
} from '../workspace/MarketplaceLayout'
import { InstalledSkillStrip, RemoteSkillStrip, SkillMarketDevice } from './SkillMarketDevice'
import { useSkillDevice } from './useSkillDevice'
import { SegmentedControl, Checkbox } from '@wegent/collaboration/controls'
import { ActionMenu } from '@/components/common/ActionMenu'
import { SkillCard, SkillDetails, type SkillCommand } from './SkillCards'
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
import {
  useImperativeHandle,
  type Ref,
  useRef,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import { FilePlus2, GitBranch, Plus, Settings2, FolderOpen, RefreshCw } from 'lucide-react'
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

type PanelProps = {
  returning?: boolean
  sidebarCollapsed: boolean
  saveRef: Ref<() => void>
}

export function SkillsPanel(props: PanelProps) {
  const cloud = useSkillCloud()
  return <SkillMarket key={cloud?.account ?? 'local'} cloud={cloud} {...props} />
}
type Selection = {
  row: MarketRow
  mode: 'details' | 'config' | 'install' | 'copy' | 'edit' | 'share'
  document?: SkillDocument
  access?: PluginAccessResponse
}
function SkillMarket({
  sidebarCollapsed,
  cloud,
  returning,
  saveRef,
}: PanelProps & { cloud: SkillCloud | null }) {
  const { previous: saved, manage, save } = useSkillMarketNavigation()
  const previous = returning ? saved : undefined
  const { t } = useTranslation('capabilities')
  const { t: common } = useTranslation('common')
  const device = useSkillDevice()
  const search = useRef<MarketplaceSearchInputHandle>(null)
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
  const [page, changePage] = useState(previous?.page ?? 0)
  function setPage(next: number) {
    if (scroll.current) scroll.current.scrollTop = 0
    changePage(next)
  }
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
  const browsing = filter === 'wegent' && market.view === 'market'
  const currentLocation = (): MarketLocation => ({
    projectPath,
    filter,
    query: browsing ? query : (search.current?.getValue() ?? query),
    hideSetup,
    page,
    view: market.view,
    history: market.history,
    keyword: market.keyword,
    marketQuery,
  })
  useImperativeHandle(saveRef, () => () => save(currentLocation()))
  const openManagement = () => manage(currentLocation())
  const index = useMemo(
    () =>
      market.items.map(row => ({
        row,
        text: [row.title, row.description, row.skill?.name, row.author].join(' ').toLowerCase(),
      })),
    [market.items]
  )
  const groups = useMemo(() => {
    const term = query.trim().toLowerCase()
    const group = () => ({ visible: [] as MarketRow[], installed: [] as MarketRow[] })
    const groups = { all: group(), created: group(), shared: group(), wegent: group() }
    for (const { row, text } of index) {
      if (hideSetup && row.compatibility && needsSetup(row.compatibility)) continue
      if (term && !text.includes(term)) continue
      const source = groups[row.kind === 'imported' ? 'created' : row.kind]
      groups.all.visible.push(row)
      source.visible.push(row)
      if (row.skill) {
        groups.all.installed.push(row)
        source.installed.push(row)
      }
    }
    return groups
  }, [index, query, hideSetup])
  const { visible, installed } = groups[filter]
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1))
  const busy = Boolean(pending)
  const ready = snapshot.status === 'ready'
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
      search.current?.clear()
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

  const emptyMessage =
    query || (browsing && market.keyword)
      ? 'noSearchResults'
      : filter === 'shared'
        ? 'noShared'
        : filter === 'wegent'
          ? 'noWegent'
          : 'noSkills'
  const refreshing = loading || remoteBusy || device.refreshing
  async function chooseProject() {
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
  }
  return (
    <MarketplacePage kind="skills" sidebarCollapsed={sidebarCollapsed}>
      <MarketplaceHeader
        kind="skills"
        title={t('market')}
        device={
          <SkillMarketDevice
            device={device}
            projectPath={projectPath}
            busy={busy}
            chooseProject={chooseProject}
          />
        }
      >
        <ControlButton
          type="button"
          variant="unstyled"
          className="plugin-market-icon-button disabled:opacity-50"
          disabled={refreshing || busy}
          data-testid="skills-refresh"
          tooltip={t('refresh')}
          aria-label={t('refresh')}
          onClick={() => {
            setNotice('')
            setError('')
            void refresh()
            void market.reload()
            if (device.remote) void device.refreshDevice()
          }}
        >
          <RefreshCw className={refreshing ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
        </ControlButton>
        <ActionMenu
          testId="skills-create-menu"
          placement="bottom-end"
          triggerClassName="electron-titlebar-interactive-region"
          itemClassName="electron-titlebar-interactive-region"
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

        <ControlButton
          type="button"
          variant="unstyled"
          data-testid="skills-manage"
          className="plugin-market-action-button"
          disabled={busy}
          onClick={openManagement}
        >
          <Settings2 className="h-[17px] w-[17px]" aria-hidden />
          {t('manage')}
        </ControlButton>
      </MarketplaceHeader>
      <MarketplaceToolbar
        kind="skills"
        search={
          <form
            className="flex w-full items-center gap-2"
            onSubmit={e => {
              e.preventDefault()
              if (browsing) {
                market.change('market', marketQuery.trim())
                setPage(0)
              }
            }}
          >
            <MarketplaceSearchInput
              ref={search}
              key={market.view}
              inputTestId="skills-search"
              clearTestId="skills-search-clear"
              label={t('searchSkills')}
              placeholder={t(browsing ? 'searchMarket' : 'searchSkills')}
              clearLabel={common('workbench.plugins_clear_search')}
              initialValue={browsing ? marketQuery : query}
              debounceMs={browsing ? 0 : undefined}
              onQueryChange={value => {
                setPage(0)
                if (browsing) {
                  setMarketQuery(value)
                  if (!value && market.keyword) market.change('market')
                } else setQuery(value)
              }}
            />
            {browsing && (
              <Button size="sm" variant="outline" type="submit" data-testid="wegent-search-submit">
                {t('search')}
              </Button>
            )}
          </form>
        }
      >
        <SegmentedControl
          className="w-max min-w-full md:w-max"
          label={t('market')}
          value={filter}
          options={sources.map(value => ({
            value,
            label:
              value === 'shared' ? common('workbench.plugins_distribution_workspace') : t(value),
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
      </MarketplaceToolbar>
      {device.failed && (
        <p role="alert" className="text-sm text-destructive">
          {common('workbench.cloud_work_computers_load_failed')}
        </p>
      )}
      {filter === 'wegent' && cloud && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {(['available', 'market'] as const).map(view => (
            <Button
              key={view}
              variant={view === market.view ? 'secondary' : 'ghost'}
              size="sm"
              data-testid={'wegent-source-' + view}
              onClick={() => {
                search.current?.clear()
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
        className="plugin-market-scroll-region min-h-0 flex-1 overflow-y-auto pb-14"
        data-testid="skills-market-scroll-region"
        aria-busy={loading || remoteBusy}
      >
        {device.remote ? (
          <>
            {device.resource ? (
              <RemoteSkillStrip
                resource={device.resource}
                sidebarCollapsed={sidebarCollapsed}
                query={query}
                manage={openManagement}
              />
            ) : (
              <p role="status">{common('workbench.device_management_' + device.access)}</p>
            )}
            <p className="mb-3 text-sm text-text-secondary">{t('marketLocalScope')}</p>
          </>
        ) : (
          !loading && (
            <InstalledSkillStrip
              sidebarCollapsed={sidebarCollapsed}
              query={query}
              manage={openManagement}
              rows={installed}
              open={row => act('details', row)}
            />
          )
        )}
        {!loading &&
          !remoteBusy &&
          !visible.length &&
          (cloud || filter === 'created' || filter === 'all') && (
            <p className="py-12 text-center text-text-secondary">{t(emptyMessage)}</p>
          )}
        <div className="plugin-market-card-grid">
          {visible
            .slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
            .map((row, index) => (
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
    </MarketplacePage>
  )
}
