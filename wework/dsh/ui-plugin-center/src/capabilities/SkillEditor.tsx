import { useState } from 'react'
import { TextField, Textarea } from '@wegent/collaboration/controls'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { saveSkillDocument, type SkillDocument } from '@/api/local/capabilities'
import { SnapshotTooLarge, nextVersion, verifyShare, publishSkill } from '@/api/skillSharing'
import type { PluginAccessResponse } from '@/types/api'
import { PluginShareDialog } from '../PluginShareDialog'
import { rememberOrigin, skillIdentifier } from './skillOrigin'
import type { MarketRow, SkillCloud } from './skillMarket'
import { CapabilityDialog } from './CapabilityDialog'

interface Props {
  row: MarketRow
  document: SkillDocument
  close: () => void
  done: (notice: string) => void
}
export function SkillEditor({
  row,
  document,
  close,
  done,
  projectPath,
  copy,
  cloud,
}: Props & { copy: boolean; projectPath: string; cloud: SkillCloud | null }) {
  const { t } = useTranslation('capabilities')
  const [title, setTitle] = useState(copy ? t('copyName', { name: row.title }) : row.title)
  const [description, setDescription] = useState(document.description)
  const [body, setBody] = useState(document.body)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save() {
    if (!row.skill || busy) return
    setBusy(true)
    try {
      if (copy && row.kind === 'shared') {
        if (!cloud || !row.share) throw new Error('Missing grant')
        await verifyShare(cloud.api, row.share, true)
      }
      const slug = copy ? skillIdentifier(title.trim()) : undefined
      const { path } = await saveSkillDocument(
        row.skill.path,
        { ...document, description: description.trim(), body: body.trim() },
        row.skill.scope === 'repo' ? projectPath : undefined,
        slug
      )
      const origin = copy
        ? { kind: 'created' as const, version: '1.0.0' }
        : { ...row.origin!, version: nextVersion(row.version) }
      rememberOrigin(path, { ...origin, title: title.trim() })
      done(t('saved'))
    } catch {
      setError(t('saveFailed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <CapabilityDialog
      id="skill-editor"
      title={t(copy ? 'copy' : 'edit')}
      busy={busy}
      onClose={close}
    >
      <form
        className="space-y-4"
        onSubmit={e => {
          e.preventDefault()
          void save()
        }}
      >
        <p className="text-sm text-text-secondary">{t(copy ? 'copyHint' : 'editHint')}</p>
        <label className="block space-y-2">
          {t('name')}
          <TextField
            data-testid="skill-edit-name"
            className="w-full"
            required
            maxLength={100}
            disabled={busy}
            value={title}
            onChange={e => setTitle(e.target.value)}
          />
        </label>
        <label className="block space-y-2">
          {t('description')}
          <Textarea
            data-testid="skill-edit-description"
            rows={2}
            className="w-full"
            required
            disabled={busy}
            value={description}
            onChange={e => setDescription(e.target.value)}
          />
        </label>
        <label className="block space-y-2">
          {t('instructions')}
          <Textarea
            data-testid="skill-edit-body"
            rows={8}
            className="w-full"
            required
            disabled={busy}
            value={body}
            onChange={e => setBody(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <footer className="flex justify-end gap-2">
          <Button
            variant="outline"
            type="button"
            data-testid="skill-edit-cancel"
            disabled={busy}
            onClick={close}
          >
            {t('cancel')}
          </Button>
          <Button
            type="submit"
            data-testid="skill-edit-save"
            disabled={busy || !title.trim() || !body.trim() || !description.trim()}
          >
            {t('save')}
          </Button>
        </footer>
      </form>
    </CapabilityDialog>
  )
}

export function SkillShare({
  row,
  document,
  close,
  done,
  access,
  cloud,
}: Props & { access: PluginAccessResponse; cloud: SkillCloud }) {
  const { t } = useTranslation('capabilities')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const { api, requireCurrent, account } = cloud
  return (
    <PluginShareDialog
      pluginName={row.title}
      access={access}
      saving={saving}
      error={error}
      skillPreview={
        <div className="mt-2 rounded-lg bg-surface p-3 text-sm">
          {document.hasFiles && (
            <p className="mb-2 text-amber-700 dark:text-amber-400">{t('excludeFiles')}</p>
          )}
          <strong>{t('shareContents')}</strong>
          <div className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-words text-text-secondary">
            {document.name}
            {'\n'}
            {document.description}
            {'\n\n'}
            {document.body}
          </div>
        </div>
      }
      onClose={close}
      searchUsers={async q => (await api.searchPluginShareUsers(q)).users}
      searchGroups={async q => (await api.searchPluginShareGroups(q)).items}
      onSave={async change => {
        if (saving) return
        setSaving(true)
        try {
          const published = await publishSkill(
            api,
            row.title,
            document,
            row.share,
            access,
            change,
            requireCurrent
          )
          if (published && row.skill && row.origin) {
            rememberOrigin(row.skill.path, {
              ...row.origin,
              version: row.version || '1.0.0',
              publication: {
                account,
                id: published.id,
                version: row.version || '1.0.0',
                restricted: change.scope === 'restricted',
              },
            })
          }
          done(t(change.scope === 'private' ? 'privateSaved' : 'shareSaved'))
        } catch (cause) {
          setError(t(cause instanceof SnapshotTooLarge ? 'snapshotLimit' : 'shareFailed'))
        } finally {
          setSaving(false)
        }
      }}
    />
  )
}
