// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { memo, useMemo, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react'
import { ArrowLeft, KeyRound, Loader2 } from 'lucide-react'
import type {
  ConnectorImport,
  ConnectorProfile,
  ConnectorReleaseDetail,
} from '@/apis/connectorProfiles'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTranslation } from '@/hooks/useTranslation'
import { CONNECTOR_SLUG_PATTERN, normalizeConnectorSlug } from './connectorAppConfig'

interface ImportFormProps {
  release: ConnectorReleaseDetail
  profile?: ConnectorProfile
  usedSlugs?: ReadonlySet<string>
  saving: boolean
  submitLabel: string
  error: string
  onBack: () => void
  onSave: (payload: ConnectorImport) => void
}

const MAX_SLUG_LENGTH = 80

function suggestSlug(piece: string, used?: ReadonlySet<string>) {
  const base = `ap-${piece}`
  let slug = base
  for (let index = 2; used?.has(slug); index++) {
    const suffix = `-${index}`
    slug = base.slice(0, MAX_SLUG_LENGTH - suffix.length) + suffix
  }
  return slug
}

export function ConnectorImportForm({
  release,
  profile,
  usedSlugs,
  saving,
  submitLabel,
  error,
  onBack,
  onSave,
}: ImportFormProps) {
  const { t } = useTranslation('admin')
  const [restricted, setRestricted] = useState(Boolean(profile?.allowed_roles.length))
  const [roles, setRoles] = useState(profile?.allowed_roles.join('\n') ?? '')
  const [name, setName] = useState(profile?.name ?? release.name)
  const suggestion = useMemo(
    () => suggestSlug(release.piece, usedSlugs),
    [release.piece, usedSlugs]
  )
  const [customSlug, setCustomSlug] = useState<string>()
  const slug = profile?.slug ?? customSlug ?? suggestion
  const [{ previous, removed }] = useState(() => {
    const available = new Set(release.tools.map(tool => tool.name))
    const previous = new Set(profile?.tools)
    return { previous, removed: [...previous].filter(tool => !available.has(tool)) }
  })
  const [toolCount, setToolCount] = useState(previous.size - removed.length)
  const normalized = profile?.slug ?? normalizeConnectorSlug(slug)
  const taken = !profile && usedSlugs?.has(normalized)
  const validSlug =
    !taken &&
    normalized.startsWith('ap-') &&
    normalized.length > 3 &&
    CONNECTOR_SLUG_PATTERN.test(normalized)
  // A custom role can contain a comma. Preserve it as one grant when editing a release.
  const allowedRoles = restricted
    ? [
        ...new Set(
          roles
            .split('\n')
            .map(role => role.trim())
            .filter(Boolean)
        ),
      ]
    : []
  const invalidRole = allowedRoles.some(role => [...role].length > 20)
  const valid =
    validSlug &&
    name.trim() &&
    toolCount > 0 &&
    !invalidRole &&
    (!restricted || allowedRoles.length > 0)
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!valid || saving) return
    onSave({
      slug: normalized,
      name: name.trim(),
      auth_type: release.auth_type,
      allowed_roles: allowedRoles,
      tools: new FormData(event.currentTarget).getAll('tool').map(String),
      revision: profile?.revision ?? null,
    })
  }

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-col">
      <div className="min-h-0 space-y-5 overflow-y-auto p-4 md:p-6">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="import-connector-name">{t('connector_apps.fields.name')}</Label>
            <Input
              id="import-connector-name"
              data-testid="import-connector-name"
              className="max-md:h-11"
              required
              disabled={saving}
              maxLength={128}
              value={name}
              onChange={event => setName(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="import-connector-slug">{t('connector_apps.fields.slug')}</Label>
            <Input
              id="import-connector-slug"
              data-testid="import-connector-slug"
              className="max-md:h-11"
              required
              disabled={saving || Boolean(profile)}
              autoCapitalize="none"
              spellCheck={false}
              maxLength={MAX_SLUG_LENGTH}
              aria-invalid={!validSlug}
              aria-describedby={validSlug ? undefined : 'import-connector-slug-error'}
              value={slug}
              onChange={event => setCustomSlug(event.target.value)}
            />
            {!validSlug && (
              <p id="import-connector-slug-error" className="text-xs text-error">
                {t(taken ? 'connector_apps.import.slug_taken' : 'connector_apps.import.slug_hint')}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="import-connector-visibility">
              {t('connector_apps.fields.visibility')}
            </Label>
            <Select
              disabled={saving}
              value={restricted ? 'roles' : 'all'}
              onValueChange={value => setRestricted(value === 'roles')}
            >
              <SelectTrigger
                id="import-connector-visibility"
                data-testid="import-connector-visibility"
                className="bg-surface max-md:h-11"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {['all', 'roles'].map(value => (
                  <SelectItem
                    key={value}
                    value={value}
                    data-testid={`import-visibility-${value}`}
                    className="max-md:min-h-11"
                  >
                    {t(`connector_apps.visibility.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {restricted && (
            <div className="space-y-1.5">
              <Label htmlFor="import-connector-roles">
                {t('connector_apps.fields.allowed_roles')}
              </Label>
              <Textarea
                id="import-connector-roles"
                data-testid="import-connector-roles"
                className="min-h-11 py-2 md:min-h-10"
                rows={1}
                required
                aria-invalid={invalidRole}
                aria-describedby="import-roles-hint"
                disabled={saving}
                value={roles}
                onChange={event => setRoles(event.target.value)}
              />
              <p
                id="import-roles-hint"
                className={invalidRole ? 'text-xs text-error' : 'text-xs text-text-muted'}
              >
                {t('connector_apps.import.roles_hint')}
              </p>
            </div>
          )}
          <div className={restricted ? 'md:col-span-2' : undefined}>
            <p className="text-sm font-medium">{t('connector_apps.fields.auth_type')}</p>
            <p className="mt-1.5 flex min-h-10 items-center gap-2 text-sm text-text-secondary">
              <KeyRound className="h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0 break-words">
                {release.auth_type === 'bearer'
                  ? t('connector_apps.import.credentials', {
                      fields: release.credential_fields.map(field => field.label).join(', '),
                    })
                  : t(`connector_apps.auth.${release.auth_type}`)}
              </span>
            </p>
          </div>
        </div>
        <fieldset className="min-w-0 space-y-2">
          <legend className="text-sm font-medium">
            {t('connector_apps.profiles.tools')}
            <span className="ml-2 text-xs font-normal text-text-muted" aria-live="polite">
              {toolCount === 0
                ? t('connector_apps.import.choose_tools')
                : t('connector_apps.import.selected', {
                    count: toolCount,
                    total: release.tools.length,
                  })}
            </span>
          </legend>
          {removed.length > 0 && (
            <p className="break-words text-sm text-text-secondary">
              {t('connector_apps.import.removed', { tools: removed.join(', ') })}
            </p>
          )}
          <ToolPicker
            release={release}
            previous={previous}
            saving={saving}
            onCountChange={setToolCount}
          />
        </fieldset>
      </div>
      <div className="space-y-3 border-t border-border p-4 md:px-6">
        {profile && (
          <p className="text-xs text-text-secondary">
            {t(
              profile.auth_type === 'none'
                ? 'connector_apps.import.apply'
                : 'connector_apps.import.reconnect'
            )}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-error">
            {t(`connector_apps.import.${error}`)}
          </p>
        )}
        <DialogFooter className="flex-row flex-wrap justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            data-testid="back-connector-releases"
            className="max-md:h-11"
            disabled={saving}
            onClick={onBack}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            {t('connector_apps.import.back')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="max-md:h-11"
            disabled={saving || !valid}
            data-testid="confirm-connector-import"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {submitLabel}
          </Button>
        </DialogFooter>
      </div>
    </form>
  )
}

const ToolPicker = memo(function ToolPicker({
  release,
  previous,
  saving,
  onCountChange,
}: Pick<ImportFormProps, 'release' | 'saving'> & {
  previous: Set<string>
  onCountChange: Dispatch<SetStateAction<number>>
}) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
      {release.tools.map(tool => (
        <label
          key={tool.name}
          className="flex min-h-11 cursor-pointer items-start gap-3 p-3 transition-colors hover:bg-surface has-[[data-state=checked]]:bg-primary/5"
        >
          <Checkbox
            name="tool"
            value={tool.name}
            disabled={saving}
            defaultChecked={previous.has(tool.name)}
            data-testid={`import-tool-${tool.name}`}
            className="mt-0.5"
            onCheckedChange={checked => {
              onCountChange(count => count + (checked ? 1 : -1))
            }}
          />
          <span className="min-w-0 space-y-1">
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="min-w-0 break-words text-sm font-medium">{tool.display_name}</span>
              <code className="break-all text-xs text-text-muted">{tool.name}</code>
            </span>
            {tool.description && (
              <span className="block break-words text-sm text-text-secondary">
                {tool.description}
              </span>
            )}
          </span>
        </label>
      ))}
    </div>
  )
})
