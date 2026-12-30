import { TextField, Textarea, Checkbox, SelectField } from '@wegent/collaboration/controls'
import { SkillPager, PAGE_SIZE } from './SkillPager'
import { createSkillPreviewResource } from './capabilityResources'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import {
  forgetInstallation,
  rememberOrigin,
  skillIdentifier,
  installation,
  nameConflict,
  recordInstall,
  type WegentSelection,
} from './skillOrigin'
import {
  previewDraft,
  previewWegentSkill,
  previewSkills,
  installSkills,
} from '@/api/local/capabilities'
import { useTranslation } from '@/hooks/useTranslation'
import { hiddenByDefault, localCompatibility, type PreviewCheck } from './skillCompatibility'
import { CapabilityDialog } from './CapabilityDialog'

const SOURCES_KEY = 'wework.skill-repositories'
function savedSources(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SOURCES_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : []
  } catch {
    return []
  }
}
export function SkillInstallDialog({
  kind,
  wegent,
  projectPath,
  onClose,
  onChecked,
  onInstalled,
}: {
  kind: 'git' | 'local' | 'draft' | 'wegent'
  wegent?: WegentSelection
  projectPath: string
  onClose: () => void
  onChecked?: (result: PreviewCheck) => void
  onInstalled: (warning?: boolean) => void
}) {
  const { t } = useTranslation('capabilities')
  const [source, setSource] = useState(wegent?.item.name ?? '')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [gitRef, setGitRef] = useState('')
  const [remember, setRemember] = useState(true)
  const [scope, setScope] = useState<'personal' | 'project'>('personal')
  const target = scope === 'project' ? projectPath : undefined
  const receipt = wegent && installation(wegent, target)
  const [previewResource] = useState(createSkillPreviewResource)
  const preview = useSyncExternalStore(
    previewResource.subscribe,
    previewResource.getSnapshot,
    previewResource.getSnapshot
  )
  const [selected, setSelected] = useState<string[]>([])
  const candidate = preview?.skills[0]
  const conflict = wegent && candidate && nameConflict(wegent, candidate.name, receipt, target)
  const incompatible = Boolean(
    preview &&
    wegent &&
    hiddenByDefault('downloaded', localCompatibility(wegent.item, preview.requirements))
  )
  const [page, setPage] = useState(0)
  const selectedPaths = useMemo(() => new Set(selected), [selected])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function choose(directory: boolean) {
    try {
      const result = await invokeDesktopHost<{ canceled: boolean; filePaths: string[] }>(
        'dialog.open',
        {
          properties: [directory ? 'openDirectory' : 'openFile'],
          ...(!directory ? { filters: [{ name: 'Skills ZIP', extensions: ['zip'] }] } : {}),
        }
      )
      if (!result.canceled && result.filePaths[0]) setSource(result.filePaths[0])
    } catch {
      setError(t('pickerFailed'))
    }
  }
  async function readSource() {
    let downloaded = false
    setBusy(true)
    setError('')
    try {
      let result
      if (wegent) {
        const archive = await wegent.source.download(wegent.item)
        downloaded = true
        result = await previewWegentSkill(wegent.item.name, wegent.item.id, archive)
      } else if (kind === 'draft') {
        result = await previewDraft(skillIdentifier(name.trim()), description.trim(), source.trim())
      } else {
        result = await previewSkills(
          source.trim(),
          kind === 'git' ? 'git' : 'local',
          gitRef.trim() || undefined
        )
      }
      if (!previewResource.accept(result)) return
      if (wegent)
        onChecked?.({
          status: 'downloaded',
          requirements: result.requirements,
          name: result.skills[0].name,
        })
      setPage(0)
      setSelected(wegent || kind === 'draft' ? result.skills.map(skill => skill.path) : [])
      if (kind === 'git' && remember) {
        try {
          localStorage.setItem(
            SOURCES_KEY,
            JSON.stringify(
              [source.trim(), ...savedSources().filter(s => s !== source.trim())].slice(0, 10)
            )
          )
        } catch {
          /* Installation is independent of optional UI history. */
        }
      }
    } catch (e) {
      const denied =
        wegent &&
        e &&
        typeof e === 'object' &&
        'status' in e &&
        [401, 403, 404].includes(Number(e.status))
      if (downloaded) onChecked?.({ status: 'archiveFailed' })
      else if (denied && e.status !== 401) onChecked?.({ status: 'unavailable' })
      setError(t(denied ? 'downloadDenied' : wegent ? 'downloadFailed' : 'previewFailed'))
    } finally {
      setBusy(false)
    }
  }
  async function install() {
    if (!preview || incompatible || conflict) return
    setBusy(true)
    setError('')
    try {
      if (receipt && !receipt.path.endsWith('/' + preview.skills[0].name + '/SKILL.md'))
        throw new Error('Skill name changed')
      const result = receipt
        ? await installSkills(preview.token, selected, target, receipt.digest)
        : await installSkills(preview.token, selected, target)
      previewResource.installed()
      let warning = false
      if (wegent) {
        try {
          if (!result.digest) throw new Error('Missing local digest')
          recordInstall(wegent, target, result.installed[0], result.digest, preview.requirements)
        } catch {
          warning = true
        }
      }
      try {
        for (const folder of result.installed) {
          const path = folder + '/SKILL.md'
          if (!wegent) forgetInstallation(path)
          rememberOrigin(
            path,
            wegent
              ? {
                  kind: 'wegent',
                  compatibility: localCompatibility(wegent.item, preview.requirements),
                  title: wegent.item.displayName || wegent.item.name,
                  version: wegent.item.version,
                  account: wegent.source.account,
                  id: wegent.item.id,
                }
              : kind === 'draft'
                ? { kind: 'created', title: name.trim(), version: '1.0.0' }
                : { kind: 'imported' }
          )
        }
      } catch {
        warning = true
      }
      onInstalled(warning)
    } catch {
      setError(t(receipt ? 'replaceFailed' : 'installFailed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <CapabilityDialog
      title={t(
        wegent
          ? 'installWegent'
          : kind === 'draft'
            ? 'create'
            : kind === 'git'
              ? 'installGit'
              : 'importLocal'
      )}
      id="skill-install-dialog"
      busy={busy}
      onClose={onClose}
    >
      <form
        className="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          if (busy) return
          void (preview ? install() : readSource())
        }}
      >
        <p className="text-sm text-text-secondary">
          {t(
            preview
              ? 'selectSkills'
              : wegent
                ? 'trustHint'
                : kind === 'draft'
                  ? 'draftHint'
                  : 'readSource'
          )}
        </p>
        {wegent && (
          <p
            className="text-sm text-text-secondary"
            data-testid="wegent-preview-compatibility"
            role="status"
          >
            {t(localCompatibility(wegent.item, preview?.requirements))}
          </p>
        )}
        {!preview && wegent ? (
          <div className="break-words space-y-2">
            <h3 className="font-medium">{wegent.item.displayName || wegent.item.name}</h3>
            <p>{wegent.item.description}</p>
            <p>
              {[wegent.item.namespace, wegent.item.name, wegent.item.version]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
        ) : !preview && kind === 'draft' ? (
          <>
            <label className="block space-y-2">
              {t('name')}
              <TextField
                required
                autoFocus
                className="w-full"
                data-testid="skill-draft-name"
                maxLength={100}
                disabled={busy}
                value={name}
                onChange={event => setName(event.target.value)}
              />
            </label>
            <label className="block space-y-2">
              {t('description')}
              <TextField
                required
                className="w-full"
                data-testid="skill-draft-description"
                disabled={busy}
                value={description}
                onChange={event => setDescription(event.target.value)}
              />
            </label>
            <label className="block space-y-2">
              {t('instructions')}
              <Textarea
                required
                rows={7}
                className="w-full"
                data-testid="skill-draft-body"
                disabled={busy}
                value={source}
                onChange={event => setSource(event.target.value)}
              />
            </label>
          </>
        ) : !preview ? (
          <>
            <label className="block space-y-2">
              {t(kind === 'git' ? 'repository' : 'localPath')}
              <TextField
                autoFocus
                required
                data-testid="skill-source"
                className="w-full"
                disabled={busy}
                value={source}
                onChange={e => setSource(e.target.value)}
                list={kind === 'git' ? 'skill-repositories' : undefined}
                placeholder={
                  kind === 'git' ? 'git@git.example.test:team/skills.git' : t('localPathHint')
                }
              />
            </label>
            {kind === 'git' ? (
              <>
                <datalist id="skill-repositories">
                  {savedSources().map(s => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
                <label className="block space-y-2">
                  {t('gitRef')}
                  <TextField
                    data-testid="skill-git-ref"
                    className="w-full"
                    disabled={busy}
                    value={gitRef}
                    onChange={e => setGitRef(e.target.value)}
                    placeholder={t('defaultBranch')}
                  />
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    data-testid="skill-remember-source"
                    disabled={busy}
                    checked={remember}
                    onCheckedChange={checked => setRemember(checked === true)}
                  />
                  {t('rememberSource')}
                </label>
              </>
            ) : (
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="skill-choose-folder"
                  disabled={busy}
                  onClick={() => void choose(true)}
                >
                  {t('chooseFolder')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="skill-choose-zip"
                  disabled={busy}
                  onClick={() => void choose(false)}
                >
                  {t('chooseZip')}
                </Button>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex items-center gap-3">
              <p
                className="min-w-0 flex-1 truncate text-sm text-text-secondary"
                title={kind === 'draft' ? name : source}
              >
                {kind === 'draft' ? name : source}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                data-testid="skill-change-source"
                onClick={async () => {
                  if (!preview) return
                  setBusy(true)
                  try {
                    await previewResource.discard()
                  } catch {
                    setError(t('previewFailed'))
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                {t('change')}
              </Button>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-border rounded-lg border border-border">
              {preview.skills
                .slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
                .map((skill, index) => (
                  <label key={skill.path} className="flex cursor-pointer items-start gap-3 p-3">
                    <Checkbox
                      data-testid={`skill-candidate-${index}`}
                      disabled={busy}
                      checked={selectedPaths.has(skill.path)}
                      onCheckedChange={checked =>
                        setSelected(current =>
                          checked ? [...current, skill.path] : current.filter(p => p !== skill.path)
                        )
                      }
                      className="mt-1"
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">{skill.name}</span>
                      <span className="block text-sm text-text-secondary">{skill.description}</span>
                      <span className="block truncate text-xs text-text-muted">
                        {skill.path || 'SKILL.md'}
                      </span>
                    </span>
                  </label>
                ))}
            </div>
            <SkillPager
              id="skill-candidate"
              page={page}
              count={preview.skills.length}
              setPage={setPage}
            />
            <label className="block space-y-2">
              {t('installTo')}
              <SelectField<typeof scope>
                testId="skill-install-scope"
                accessibleLabel={t('installTo')}
                disabled={busy}
                value={scope}
                onChange={setScope}
                options={[
                  { value: 'personal', label: t('personal') },
                  { value: 'project', label: t('project'), disabled: !projectPath },
                ]}
              />
            </label>
            {conflict && (
              <p role="alert" data-testid="wegent-scope-conflict" className="text-sm">
                {t('scopeConflict', { name: candidate.name })}
              </p>
            )}
            {receipt && !conflict && (
              <p className="text-sm" role="status">
                {t('replaceHint')}
              </p>
            )}
            <p className="text-sm text-text-secondary">
              {scope === 'project' ? projectPath : t('personalHint')}
            </p>
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <footer className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="skill-install-cancel"
            disabled={busy}
            onClick={onClose}
          >
            {t('cancel')}
          </Button>
          <Button
            size="sm"
            type="submit"
            data-testid="skill-install-submit"
            disabled={
              busy ||
              (preview
                ? incompatible || conflict || !selected.length
                : !source.trim() || (kind === 'draft' && (!name.trim() || !description.trim())))
            }
          >
            {busy && <Loader2 className="animate-spin" />}
            {preview
              ? receipt
                ? t('update')
                : t('installCount', { count: selected.length })
              : t(wegent ? 'download' : kind === 'draft' ? 'preview' : 'readRepository')}
          </Button>
        </footer>
      </form>
    </CapabilityDialog>
  )
}
