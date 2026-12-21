import {
  TextField,
  Switch,
  CollapsibleRoot,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls'
import { SkillPager, PAGE_SIZE } from './SkillPager'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { FileText, FolderOpen, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { openNativeDirectoryPicker } from '@/lib/native-directory-picker'
import {
  listStandaloneSkills,
  setSkillEnabled,
  removeSkill,
  isPluginSkill,
  canRemoveSkill,
  readCapabilityHome,
  type StandaloneSkill,
} from '@/api/local/capabilities'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { queueStandaloneSkillTrial } from '@/features/plugins/pluginTrial'
import { navigateTo } from '@/lib/navigation'
import { forgetInstallation } from './skillOrigin'
import { WegentSkills } from './WegentSkills'
import { SkillInstallDialog } from './SkillInstallDialog'

const EMPTY_SKILLS: StandaloneSkill[] = []

function createSkillInventoryResource(projectPath: string) {
  let loaded = false
  return createAsyncResource(JSON.stringify(['standalone-skills', projectPath]), () => {
    const forceReload = loaded
    loaded = true
    return listStandaloneSkills(projectPath || undefined, forceReload)
  })
}

export function SkillsPanel({ onManagePlugin }: { onManagePlugin: () => void }) {
  const { t } = useTranslation('capabilities')
  const [projectPath, setProjectPath] = useState('')
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState('')
  const [actionError, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [kind, setKind] = useState<'git' | 'local' | 'draft' | null>(null)
  const [source, setSource] = useState<'installedSkills' | 'wegent'>('installedSkills')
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
  const installedPaths = useMemo(
    () => new Set(skills.map(s => s.path.replaceAll('\\', '/'))),
    [skills]
  )
  const home = homeSnapshot.data ?? ''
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
  const [page, setPage] = useState(0)
  const index = useMemo(
    () =>
      skills.map(skill => ({
        skill,
        text: [skill.name, skill.description].join(' ').toLocaleLowerCase(),
        scope: isPluginSkill(skill)
          ? 'fromPlugin'
          : skill.scope === 'repo'
            ? 'project'
            : skill.scope === 'user'
              ? 'personal'
              : 'system',
      })),
    [skills]
  )
  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase()
    return index.filter(
      row => (filter === 'all' || row.scope === filter) && (!term || row.text.includes(term))
    )
  }, [index, filter, query])
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1))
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
  function onInstalled(warning = false) {
    setKind(null)
    setSource('installedSkills')
    setNotice(t(warning ? 'receiptFailed' : 'installed'))
    setError('')
    setPage(0)
    setQuery('')
    setFilter('all')
    void refresh()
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
  return (
    <section
      data-testid="skills-panel"
      className="mx-auto flex h-full min-h-0 w-full max-w-[1120px] flex-col px-5 py-5 md:px-10"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="plugin-market-title">{t('skills')}</h2>
          <p className="mt-1 text-sm text-text-secondary">{t('skillsDescription')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={loading}
            data-testid="skills-refresh"
            aria-label={t('refresh')}
            onClick={() => {
              setError('')
              void refresh()
            }}
          >
            <RefreshCw className={loading ? 'animate-spin' : ''} />
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-testid="skills-import"
            onClick={() => setKind('local')}
          >
            {t('importLocal')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-testid="skills-install-git"
            onClick={() => setKind('git')}
          >
            {t('installGit')}
          </Button>
          <Button size="sm" data-testid="skills-create" onClick={() => setKind('draft')}>
            {t('create')}
          </Button>
        </div>
      </header>
      <div className="mt-4 flex flex-wrap items-center gap-2 border-b border-border pb-3">
        {(['installedSkills', 'wegent'] as const).map(id => (
          <Button
            key={id}
            size="sm"
            variant={source === id ? 'secondary' : 'ghost'}
            aria-pressed={source === id}
            data-testid={`skills-source-${id}`}
            onClick={() => {
              setSource(id)
              setNotice('')
              setError('')
            }}
          >
            {t(id)}
          </Button>
        ))}
        <div className="min-w-0 flex-1 truncate text-sm text-text-muted" title={projectPath}>
          {projectPath}
        </div>
        <Button
          size="sm"
          variant="outline"
          data-testid="skills-project"
          onClick={async () => {
            try {
              const path = await openNativeDirectoryPicker(projectPath || undefined)
              if (path && path !== projectPath) {
                setError('')
                setPage(0)
                setProjectPath(path)
                setNotice('')
              }
            } catch {
              setError(t('pickerFailed'))
            }
          }}
        >
          <FolderOpen />
          {t('selectProject')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="my-3 text-sm text-red-600">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="my-3 text-sm text-text-secondary">
          {notice}
        </p>
      )}
      {source === 'wegent' ? (
        <WegentSkills
          home={home}
          installedPaths={installedPaths}
          localReady={snapshot.status === 'ready'}
          projectPath={projectPath}
          onInstalled={onInstalled}
        />
      ) : (
        <>
          <div className="my-4 flex gap-3">
            <TextField
              data-testid="skills-search"
              className="w-full max-w-sm"
              value={query}
              onChange={e => {
                setPage(0)
                setQuery(e.target.value)
              }}
              placeholder={t('searchSkills')}
              aria-label={t('searchSkills')}
            />
          </div>
          <div className="mb-3 flex flex-wrap gap-1" role="group" aria-label={t('scope')}>
            {['all', 'personal', 'project', 'fromPlugin'].map(value => (
              <Button
                key={value}
                size="sm"
                variant={filter === value ? 'secondary' : 'ghost'}
                aria-pressed={filter === value}
                data-testid={`skills-filter-${value}`}
                onClick={() => {
                  setPage(0)
                  setFilter(value)
                }}
              >
                {t(value)}
              </Button>
            ))}
          </div>
          {loading && <p role="status">{t('loading')}</p>}
          <div className="min-h-0 flex-1 overflow-auto divide-y divide-border" aria-busy={loading}>
            {!error && !loading && !visible.length && (
              <p className="py-12 text-center text-text-secondary">
                {t(query ? 'noSearchResults' : 'noSkills')}
              </p>
            )}
            {visible
              .slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
              .map(({ skill, scope }, index) => (
                <div
                  key={skill.path}
                  data-testid={`skill-row-${index}`}
                  className="flex items-start gap-3 py-4"
                >
                  <FileText className="mt-1 size-5 shrink-0 text-text-secondary" />
                  <div className="min-w-0 flex-1">
                    <h3 className="font-medium">{skill.name}</h3>
                    <p className="mt-1 text-sm text-text-secondary">{skill.description}</p>
                    <p className="mt-1 text-xs text-text-muted">{t(scope)}</p>
                    <CollapsibleRoot className="mt-1 text-xs text-text-muted">
                      <CollapsibleTrigger
                        data-testid={`skill-path-${index}`}
                        className="cursor-pointer"
                      >
                        {t('viewPath')}
                      </CollapsibleTrigger>
                      <CollapsiblePanel>
                        <p className="break-all py-1">{skill.path}</p>
                      </CollapsiblePanel>
                    </CollapsibleRoot>
                  </div>
                  {skill.enabled && (
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid={`skill-use-${index}`}
                      onClick={() => runSkill(skill)}
                    >
                      {t('use')}
                    </Button>
                  )}
                  {isPluginSkill(skill) ? (
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid={`skill-manage-plugin-${index}`}
                      onClick={onManagePlugin}
                    >
                      {t('managePlugin')}
                    </Button>
                  ) : (
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={skill.enabled}
                        aria-label={t(skill.enabled ? 'disableSkill' : 'enableSkill', {
                          name: skill.name,
                        })}
                        disabled={Boolean(pending)}
                        data-testid={`skill-toggle-${index}`}
                        onCheckedChange={() => void toggle(skill)}
                      />
                      {canRemoveSkill(skill, home, projectPath) && (
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`skill-remove-${index}`}
                          disabled={Boolean(pending)}
                          onClick={() => setRemoving(skill)}
                        >
                          {t('uninstall')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              ))}
          </div>
          <SkillPager id="skills" page={currentPage} count={visible.length} setPage={setPage} />
          <p className="mt-4 text-xs text-text-muted">{t('personalHint')}</p>
        </>
      )}
      {kind && (
        <SkillInstallDialog
          kind={kind}
          projectPath={projectPath}
          onClose={() => setKind(null)}
          onInstalled={onInstalled}
        />
      )}
      <ConfirmDialog
        open={Boolean(removing)}
        title={t('uninstall')}
        description={t('removeSkillConfirm', { name: removing?.name })}
        cancelLabel={t('cancel')}
        confirmLabel={t('uninstall')}
        confirmTestId="skill-remove-confirm"
        destructive
        pending={Boolean(pending)}
        onClose={() => setRemoving(null)}
        onConfirm={() => void uninstall()}
      />
    </section>
  )
}
